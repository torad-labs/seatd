import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder } from "../../acp/_acp-owned-processes.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { askSession, listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { a, b } from "../../translators/_desktop-samples.ts";
import { clickTrace } from "../../translators/_desktop-steering.ts";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

afterAll(endOwned);
interface Fixture {
  answers: JsonRecord[];
  events: Observation[];
  hooks: DirectHooks;
  supply(payload: JsonRecord): void;
  expired: PromiseWithResolvers<void>;
  answer(): void;
}
async function connectQuestion(
  hooks: DirectHooks,
  answers: JsonRecord[],
  expired: PromiseWithResolvers<void>,
): Promise<void> {
  const root = `/tmp/sd-route-${crypto.randomUUID()}`;
  const done = ownFolder(root);
  const ready = Promise.withResolvers<void>();
  const socket = listenForHooks(root, (request): void => {
    const received = hookRunOf({
      ...request,
      gone: expired.promise,
      answer: (response: JsonRecord): void => {
        answers.push(response);
        request.answer(response);
      },
    });
    if (received === undefined) {
      ready.reject(new Error("missing hook"));
      return;
    }
    hooks.take(received);
    ready.resolve();
  });
  const answerReceived = askSession(root, {
    conversationId: "root",
    hookEventName: "PreToolUse",
    stepIdx: 1,
    toolCall: {
      name: "ask_question",
      id: "q",
      args: { questions: [{ question: "Color?", options: ["Red", "Blue"] }] },
    },
  });
  const close = (): void => {
    socket.close();
    done();
  };
  answerReceived.then(close, close);
  expired.promise.then(close, close);
  await Promise.race([ready.promise, answerReceived]);
}
async function fixture(): Promise<Fixture> {
  const answers: JsonRecord[] = [];
  const events: Observation[] = [];
  const expired = Promise.withResolvers<void>();
  const hooks = new DirectHooks(
    (event): void => {
      events.push(event);
    },
    () => "address",
  );
  function supply(payload: JsonRecord): void {
    const hook = hookRunOf({
      payload: { conversationId: "root", ...payload },
      gone: expired.promise,
      answer: (reply: JsonRecord): void => {
        answers.push(reply);
      },
    });
    if (!hook) {
      throw new Error("invalid stimulus");
    }
    hooks.take(hook);
  }
  await connectQuestion(hooks, answers, expired);
  function answer(): void {
    hooks.answer({
      kind: "decision",
      id: "address",
      call: "q",
      verdict: "answer",
      answer: { answers: { "Color?": "Blue" } },
    });
  }
  return { answers, events, hooks, supply, expired, answer };
}

function click(hooks: DirectHooks, isEqual: boolean, extra: string[], mode: string): void {
  const trace = clickTrace(
    { mode: "held", capability: false, late: false, accepted: false, removable: false, equal: isEqual },
    extra,
  );
  for (const intent of trace.sent) {
    const cmd = desktopCommand(encodeDesktop(intent));
    if (cmd.kind === "waiting") {
      hooks.transfer.notice(cmd);
    }
    if (cmd.kind === "defer" && mode !== "missing") {
      hooks.transfer.fragment(cmd);
    }
    if (cmd.kind === "steer" && mode !== "deferred") {
      hooks.transfer.fragment(cmd);
    }
  }
}
function transcript(text: string[]): Promise<string> {
  const lines = text.map((value, i) =>
    JSON.stringify(
      wireObject([
        ["step_index", i + 2],
        ["type", "USER_INPUT"],
        ["status", "DONE"],
        ["content", `<USER_REQUEST>\n${value}\n</USER_REQUEST>`],
      ]),
    ),
  );
  return Promise.resolve(lines.join("\n"));
}
for (const [name, labels] of [
  ["pair", ["A", "B"]],
  ["equal", ["A", "A"]],
  ["larger", ["A", "B", "D", "E", "F"]],
] as const) {
  test(`one question and one invocation transfer the complete ${name} in order`, async () => {
    const f = await fixture();
    const more = labels.slice(2);
    click(f.hooks, name === "equal", more, "complete");
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    expect(f.answers.at(-1)).toEqual({ injectSteps: labels.map((userMessage) => ({ userMessage })) });
    expect(f.events.filter((e) => e.kind === "pickup")).toEqual([]);
    await f.hooks.transfer.confirm(() => transcript([...labels]));
    expect(f.events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual([a, b, ...more]);
    f.hooks.close();
  });
}
for (const mode of ["missing", "deferred", "cancel", "preview", "expired", "disconnect", "duplicate"]) {
  test(`cannot release a ${mode} exchange on a future hook`, async () => {
    const f = await fixture();
    click(f.hooks, false, [], mode);
    if (mode === "cancel") {
      f.hooks.answer({ kind: "cancel", id: "address" });
    }
    if (mode === "expired") {
      f.expired.resolve();
      await f.expired.promise;
    }
    if (mode === "preview") {
      f.hooks.transfer.notice({
        kind: "waiting",
        id: "notice",
        isWaiting: true,
        previews: [{ uuid: "changed" }],
      });
    }
    if (mode === "disconnect") {
      f.hooks.close();
    }
    if (mode === "duplicate") {
      f.hooks.transfer.fragment({ kind: "steer", id: a, parts: ["A"] });
    }
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    f.hooks.close();
    expect(f.answers.filter((answer) => answer.injectSteps !== undefined)).toEqual([]);
  });
}
test("an addressed stop retires the question, consumes one invocation and cannot confirm itself", async () => {
  const f = await fixture();
  f.hooks.interrupt("stop");
  f.answer();
  f.supply({ hookEventName: "PreInvocation" });
  expect(f.answers.at(-1)).toEqual({ terminationBehavior: "terminate" });
  f.hooks.settleStop(false);
  expect(f.events.at(-1)).toMatchObject({ id: "stop", kind: "unavailable", reason: "uncertain" });
  f.hooks.close();
});

test("only the same root's explicit custom hook cause and terminal success verify a cooperative stop", async () => {
  const f = await fixture();
  f.hooks.interrupt("stop");
  f.supply({ hookEventName: "PreInvocation" });
  f.supply({ hookEventName: "Stop", terminationReason: "EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK" });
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
  f.hooks.interrupt("stop");
  f.supply({ hookEventName: "PreInvocation" });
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
    click(f.hooks, false, [], "complete");
    f.answer();
    f.supply({ hookEventName: "PreInvocation" });
    await f.hooks.transfer.confirm(() => transcript(input));
    expect(f.events.filter((e) => e.kind === "pickup")).toEqual([]);
    expect(f.events.filter((e) => e.kind === "unavailable").map((e) => e.id)).toEqual([a, b]);
    f.hooks.close();
  });
}
test("withdrawing a transfer fragment never applies a partial batch", async () => {
  const f = await fixture();
  click(f.hooks, false, [], "complete");
  f.hooks.transfer.invalidate(b);
  f.answer();
  f.supply({ hookEventName: "PreInvocation" });
  f.hooks.close();
  expect(f.answers.filter((reply) => reply.injectSteps !== undefined)).toEqual([]);
  expect(f.events.filter((e) => e.kind === "unavailable").map((e) => e.id)).toEqual([a, b]);
});
test("a natural owner finish cannot confirm a cooperative stop", async () => {
  const f = await fixture();
  f.hooks.interrupt("stop");
  f.supply({ hookEventName: "PreInvocation" });
  f.supply({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" });
  f.hooks.settleStop(false, true);
  expect(f.events.at(-1)).toMatchObject({ kind: "unavailable", reason: "uncertain" });
  f.hooks.close();
});
