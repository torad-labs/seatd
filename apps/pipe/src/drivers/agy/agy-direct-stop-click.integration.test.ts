import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { decodeLine, project } from "./_desktop-stdio.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

test("installed Stop additions preserve the main action and never invent queue cancellation", () => {
  const decode = (flags: object): Command =>
    decodeLine(
      JSON.stringify({
        type: "control_request",
        [wireNames.requestId]: "press",
        request: { subtype: "interrupt", ...flags },
      }),
    );
  expect(decode({ [wireNames.cancelLoopWakeups]: true })).toEqual({
    kind: "interrupt",
    id: "press",
    shouldCancelLoopWakeups: true,
  });
  expect(decode({ [wireNames.cancelQueued]: true })).toEqual({
    kind: "interrupt",
    id: "press",
    shouldCancelQueued: true,
  });
  // A stop with an option nobody here knows, or one that cannot be read, is still a stop. The option is named.
  expect(decode({ [wireNames.cancelQueued]: true, futureOption: true })).toEqual({
    kind: "interrupt",
    id: "press",
    shouldCancelQueued: true,
    omitted: ["futureOption"],
  });
  expect(decode({ [wireNames.cancelQueued]: "true" })).toEqual({
    kind: "interrupt",
    id: "press",
    omitted: [wireNames.cancelQueued],
  });
  // One addressed to a message keeps its address: it is never widened to whatever is running.
  expect(
    decode({ [wireNames.cancelQueued]: true, [wireNames.forUserMessageUuids]: ["another"] }),
  ).toMatchObject({ kind: "interrupt", target: "another" });
  expect(decode({ [wireNames.forUserMessageUuids]: ["one", "two"] }).kind).not.toBe("interrupt");
  expect(
    decode({ [wireNames.cancelQueued]: true, [wireNames.sendNow]: true, [wireNames.messageUuid]: "m" }).kind,
  ).not.toBe("interrupt");
});
test("a second Stop never attaches to a spent hook", () => {
  const observations: Observation[] = [];
  const hooks = new DirectHooks((v: Observation) => {
    observations.push(v);
  });
  const replies: unknown[] = [];
  const h = hookRunOf({
    payload: { conversationId: "owned", hookEventName: "PreInvocation" },
    gone: new Promise<void>(() => undefined),
    answer: (v: JsonRecord) => {
      replies.push(v);
    },
  });
  if (!h) {
    throw new Error("no hook");
  }
  hooks.take(h);
  expect(hooks.interrupt("press", "owned", ["cancel_loop_wakeups"])).toBe("transferring");
  expect(hooks.interrupt("foreign", "other")).toBe("unavailable");
  expect(hooks.interrupt("duplicate", "owned", ["cancel_queued"])).toBe("unavailable");
  expect(hooks.interrupt("duplicate", "owned", ["cancel_queued"])).toBe("unavailable");
  expect(replies).toEqual([{ terminationBehavior: "terminate" }]);
  expect(observations.some((v: Observation) => v.kind === "ack")).toBe(false);
  expect(project(observations).filter((v) => v.type === "control_response")).toEqual([]);
  hooks.settleStop(true);
  expect(project(observations).filter((v) => v.type === "control_response")).toHaveLength(1);
  expect(observations.filter((v: Observation) => v.kind === "ack")).toEqual([
    {
      kind: "ack",
      id: "press",
      facts: { interrupted: true, [wireNames.seatdUnavailable]: ["cancel_loop_wakeups"] },
    },
  ]);
  hooks.close();
});
