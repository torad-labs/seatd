import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { a, b, c } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  type Exchange,
  exchange,
  FOURTH,
  flush,
  input,
  interrupt,
  lifecycle,
  planner,
  promote,
  queue,
  responses,
  stop,
  submit,
  THIRD,
} from "./_owner-exchanges.adapter.ts";
import { panel as idle, paste } from "./_ownership-scene.adapter.ts";
import { panel } from "./_terminal-input.adapter.ts";

const cancelled: JsonRecord = { ...stop, terminationReason: "USER_CANCELED" };

for (const { route, expected } of [
  { route: "Escape", expected: { escape: true, invocation: [] } },
  { route: "PreInvocation", expected: { escape: false, invocation: [{ terminationBehavior: "terminate" }] } },
]) {
  test(`[ELI-01] ${route} for B cannot be confirmed by A's cancellation`, () =>
    exchange(async (s) => {
      submit(s, a, "A");
      s.append(input(1, "A"), planner(2, "reply A"));
      submit(s, b, "B");
      s.append(input(THIRD, "B"));
      s.show(panel([]));
      expect(lifecycle(s, "started")).toEqual([a, b]);
      let invocation: JsonRecord[] = [];
      let prior: JsonRecord = { ...cancelled, stepIdx: 2, lastUserInput: "A" };
      if (route === "PreInvocation") {
        invocation = s.hook({ hookEventName: "PreInvocation", stepIdx: THIRD });
        prior = { ...cancelled, lastUserInput: "A" };
      }
      expect(await s.control(interrupt)).toBe("transferring");
      const action = { escape: s.writes.at(-1) === "\x1b", invocation };
      expect(action).toEqual(expected);
      s.hook(prior);
      expect(responses(s, "stop").filter((r) => r.subtype === "success")).toEqual([]);
      s.hook({ ...cancelled, stepIdx: FOURTH, lastUserInput: "B" });
      expect(responses(s, "stop")).toMatchObject([{ response: { interrupted: true } }]);
    }));
}

async function endWithPendingClick(s: Exchange): Promise<void> {
  submit(s, a, "P");
  s.append(input(1, "P"));
  queue(s, b, "X");
  const dispatch = await s.control(promote(b));
  if (dispatch !== "requested" || s.writes.at(-1) !== "\x1bm" || responses(s, "click").length > 0) {
    throw new Error("Expected a Send Now request without a receipt");
  }
  s.append(planner(2, "reply P"));
  s.hook({ ...stop, stepIdx: 2 });
  const results = s.frames.filter((f) => f.type === "result");
  const [reply] = results;
  if (results.length !== 1 || reply?.[wireNames.userMessageUuid] !== a || reply.result !== "reply P") {
    throw new Error("Missing the original parent result");
  }
}

test("[ELI-02] ordinary pickup of X after P ends cannot confirm Send Now into P", () =>
  exchange(async (s) => {
    await endWithPendingClick(s);
    s.append(input(THIRD, "X"));
    s.show(panel([]));
    s.show(panel([]));
    expect(lifecycle(s, "started")).toEqual([a, b]);
    expect(responses(s, "click")).toMatchObject([{ subtype: "error" }]);
    expect(responses(s, "click")[0]?.error).toContain("[uncertain]");
  }));

test("[ELI-02] P's unconfirmed promotion cannot reserve an empty editor after P ends", () =>
  exchange(async (s) => {
    await endWithPendingClick(s);
    s.show(panel(["X"]));
    await Promise.race([s.bound.read(encodeDesktop(user(c, "C", "next"))), flush()]);
    expect(s.writes.at(-1)).toBe(paste("C"));
    expect(lifecycle(s, "started")).toEqual([a]);
  }));

for (const { order, source } of [
  { order: "indexed before planner", source: { stepIdx: 2 } },
  { order: "unindexed before planner", source: { lastUserInput: "A" } },
  { order: "indexed before input", source: { stepIdx: 2 } },
]) {
  test(`[ELI-04] one natural Stop ${order} survives delayed transcript publication`, () =>
    exchange((s) => {
      submit(s, a, "A");
      if (order !== "indexed before input") {
        s.append(input(1, "A"));
      }
      s.show(panel([]));
      expect(s.hook({ ...stop, ...source })).toEqual([{ decision: "" }]);
      expect(s.frames.filter((f) => f.type === "result")).toEqual([]);
      if (order === "indexed before input") {
        s.append(input(1, "A"));
      }
      s.append(planner(2, "reply A"));
      s.show(idle);
      s.show(idle);
      expect(lifecycle(s, "started")).toEqual([a]);
      expect(s.frames.filter((f) => f.type === "result")).toMatchObject([
        { [wireNames.userMessageUuid]: a, result: "reply A", [wireNames.isError]: false },
      ]);
    }));
}
