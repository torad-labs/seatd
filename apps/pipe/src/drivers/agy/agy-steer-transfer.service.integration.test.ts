import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { a, b } from "../../translators/_desktop-samples.ts";
import { clickTrace } from "../../translators/_desktop-steering.ts";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { fixture } from "./_steer-question.adapter.ts";
import { DirectAgy } from "./agy-direct.adapter.ts";
import type { BoundaryRead } from "./agy-direct.types.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";

afterAll(endOwned);
function click(
  hooks: DirectHooks,
  isEqual: boolean,
  extra: string[],
  mode: string,
): { direct: DirectAgy; actual: string[]; expected: string[]; stdin: string[]; selectedBody: string[] } {
  const actual: string[] = [];
  const expected: string[] = [];

  const trace = clickTrace(
    { mode: "held", capability: false, late: false, accepted: false, removable: false, equal: isEqual },
    extra,
  );
  const stdin: string[] = [];
  const adapter = new DirectAgy({
    opening: { conversation: undefined },
    binary: "agy",
    hookDirectory: "<isolated>",
    uuid: (): `${string}-${string}-${string}-${string}-${string}` => crypto.randomUUID(),
    capture(effect: BoundaryRead): void {
      if (effect.channel === "stdin") {
        stdin.push(JSON.parse(effect.line).message.content[0].text);
      }
    },
  });
  adapter.identity = { conversation: "root", model: undefined };
  adapter.routes = hooks;
  adapter.input = "active";
  adapter.address = { root: "root", step: 1 };
  for (const intent of trace.sent) {
    const cmd = desktopCommand(encodeDesktop(intent));
    if (cmd.kind === "waiting") {
      actual.push(adapter.dispatch(cmd));
      expected.push("local");
    }
    if (cmd.kind === "defer" && mode !== "missing") {
      actual.push(adapter.dispatch(cmd));
      expected.push("isolated");
    }
    if (cmd.kind === "steer" && mode !== "deferred") {
      actual.push(adapter.dispatch(cmd));
      expected.push("unavailable");
    }
  }
  let selectedBody: string[];
  if (mode === "missing") {
    selectedBody = [];
  } else {
    let tail = "B";
    if (isEqual) {
      tail = "A";
    }
    selectedBody = [tail, ...extra];
  }
  return { direct: adapter, actual, expected, stdin, selectedBody };
}
for (const [name, labels] of [
  ["pair", ["A", "B"]],
  ["equal", ["A", "A"]],
  ["larger", ["A", "B", "D", "E", "F"]],
] as const) {
  test(`print cannot resurrect a held ${name} on a later invocation`, async () => {
    const f = await fixture();
    const more = labels.slice(2);
    const { actual, expected, stdin, selectedBody } = click(f.hooks, name === "equal", more, "complete");
    expect(actual).toEqual(expected);
    expect(stdin).toEqual(selectedBody);
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    expect(f.answers.some((reply) => reply.injectSteps)).toBe(false);
    expect(f.events.filter((e) => e.kind === "pickup")).toEqual([]);
    f.hooks.close();
  });
}
for (const mode of ["missing", "deferred", "cancel", "preview", "expired", "disconnect", "duplicate"]) {
  test(`cannot release a ${mode} exchange on a future hook`, async () => {
    const f = await fixture();
    const { actual, expected, stdin, selectedBody, direct } = click(f.hooks, false, [], mode);
    expect(actual).toEqual(expected);
    expect(stdin).toEqual(selectedBody);
    if (mode === "cancel") {
      f.hooks.answer({ kind: "cancel", id: "address" });
    }
    if (mode === "expired") {
      f.expired.resolve();
      await f.expired.promise;
    }
    if (mode === "preview") {
      direct.dispatch({
        kind: "waiting",
        id: "notice",
        isWaiting: true,
        previews: [{ uuid: "changed" }],
      });
    }
    if (mode === "disconnect") {
      f.hooks.close();
    }
    const repeated: string[] = [];
    if (mode === "duplicate") {
      repeated.push(direct.dispatch({ kind: "steer", id: a, parts: ["A"] }));
    }
    let duplicate: string[] = [];
    if (mode === "duplicate") {
      duplicate = ["unavailable"];
    }
    expect(repeated).toEqual(duplicate);
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    f.hooks.close();
    expect(f.answers.filter((answer) => answer.injectSteps !== undefined)).toEqual([]);
  });
}
test("a Stop without an invocation never arms a future hook or manufactures a denial", async () => {
  const f = await fixture();
  try {
    expect(f.hooks.interrupt("stop")).toBe("unavailable");
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    expect(f.hooks.steer(["fresh"])).toBe("answered");
    expect(f.answers.at(-1)?.injectSteps).toEqual([{ userMessage: "fresh" }]);
    expect(f.answers.every((v) => v.decision !== "deny" && v.terminationBehavior === undefined)).toBe(true);
  } finally {
    f.hooks.close();
  }
});

test("only the same root's explicit custom hook cause and terminal success verify a cooperative stop", async () => {
  const f = await fixture();
  f.answer();
  f.supply({ hookEventName: "PreInvocation" });
  expect(f.hooks.interrupt("stop")).toBe("transferring");
  expect(f.answers.at(-1)).toEqual({ terminationBehavior: "terminate" });
  f.supply({
    hookEventName: "Stop",
    fullyIdle: true,
    terminationReason: "EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK",
  });
  f.hooks.settleStop(false, true);
  expect(f.events.at(-1)).toEqual({
    id: "stop",
    kind: "ack",
    facts: { stopped: true, reason: "terminal_custom_hook" },
  });
  f.hooks.close();
});
test("a sibling's terminal hook does not prove that a root stop succeeded", async () => {
  const f = await fixture();
  f.answer();
  f.supply({ hookEventName: "PreInvocation" });
  expect(f.hooks.interrupt("stop")).toBe("transferring");
  expect(f.answers.at(-1)).toEqual({ terminationBehavior: "terminate" });
  f.supply({
    hookEventName: "Stop",
    conversationId: "child",
    rootConversationId: "root",
    terminationReason: "EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK",
  });
  f.hooks.settleStop(false, true);
  expect(f.events.at(-1)).toMatchObject({ id: "stop", kind: "unavailable", reason: "uncertain" });
  f.hooks.close();
});

for (const input of [["B", "A"], ["A"], ["A", "B", "B"], ["A", "B", "C"]]) {
  test(`no pickups for a different owner suffix ${input.join(",")}`, async () => {
    const f = await fixture();
    const { actual, expected, stdin, selectedBody, direct } = click(f.hooks, false, [], "complete");
    expect(actual).toEqual(expected);
    expect(stdin).toEqual(selectedBody);
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    for (const [i, text] of input.entries()) {
      direct.line(
        JSON.stringify({
          event: "step_update",
          [wireNames.conversationId]: "other",
          [wireNames.stepUpdate]: {
            [wireNames.stepIndex]: i + 2,
            [wireNames.stepType]: "user_input",
            status: "DONE",
            content: text,
          },
        }),
        f.hooks.observe,
      );
    }
    expect(f.events.filter((e) => e.kind === "pickup")).toEqual([]);
    expect(f.events.some((e) => e.kind === "ownerRead")).toBe(false);
    f.hooks.close();
  });
}
test("withdrawing a transfer fragment never applies a partial batch", async () => {
  const f = await fixture();
  const { actual, expected, stdin, selectedBody, direct } = click(f.hooks, false, [], "complete");
  expect(actual).toEqual(expected);
  expect(stdin).toEqual(selectedBody);
  expect(direct.dispatch({ kind: "withdraw", id: "recall", target: b })).toBe("internal_only");
  f.answer();
  f.supply({ hookEventName: "PreInvocation" });
  f.hooks.close();
  expect(f.answers.filter((reply) => reply.injectSteps !== undefined)).toEqual([]);
  expect(f.events.some((e) => e.kind === "withdrawal")).toBe(false);
});
test("a natural owner finish cannot confirm a cooperative stop", async () => {
  const f = await fixture();
  f.answer();
  f.supply({ hookEventName: "PreInvocation" });
  expect(f.hooks.interrupt("stop")).toBe("transferring");
  expect(f.answers.at(-1)).toEqual({ terminationBehavior: "terminate" });
  f.supply({ hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
  f.hooks.settleStop(false, true);
  expect(f.events.at(-1)).toMatchObject({ kind: "unavailable", reason: "uncertain" });
  f.hooks.close();
});

test("started before question uses only the current root hook and never a child scope", async () => {
  const f = await fixture();
  f.answer();
  const { hooks, supply, answers, events } = f;
  const { actual, expected, stdin, selectedBody } = click(hooks, false, [], "complete");
  expect(actual).toEqual(expected);
  expect(stdin).toEqual(selectedBody);
  supply({ hookEventName: "PreInvocation", conversationId: "sibling", rootConversationId: "root" });
  expect(hooks.steer(["A"])).toBe("unavailable");
  supply({ hookEventName: "PreInvocation" });
  expect(answers.some((v) => v.injectSteps)).toBe(false);
  expect(hooks.steer(["one", " message"])).toBe("answered");
  expect(answers.at(-1)?.injectSteps).toEqual([{ userMessage: "one message" }]);
  expect(hooks.steer(["B"])).toBe("unavailable");
  expect(events.some((v) => v.kind === "pickup")).toBe(false);
  hooks.close();
});
