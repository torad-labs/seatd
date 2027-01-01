import { expect, test } from "bun:test";
import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { Command, Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { bar, liveEditor, panel, queue, row, scene } from "./_ownership-scene.adapter.ts";

const { writeFileSync }: typeof fixture = fixture;
const NOTICE = "  ⎿  Interrupted · What should Antigravity CLI do instead?";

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

test("every Stop pressed before AGY answers is answered by its one notice, and one with nothing to stop at once", async () => {
  const s = scene();
  const press = (id: string): Dispatch | Promise<Dispatch> =>
    s.control({ type: "control_request", name: "interrupt", id, payload: {} });
  const replies = (): unknown[] =>
    s.frames.filter((f) => f.type === "control_response").map((f) => recordField(f, "response"));
  try {
    const { file, live } = liveEditor(s);
    s.show(panel);
    expect(await press("idle")).toBe("local");
    expect(s.writes).toEqual([]);
    const first = user(crypto.randomUUID(), "first");
    queue(s, live, [first]);
    writeFileSync(file, row("first", 0));
    live([]);
    await press("one");
    live([]);
    await press("two");
    const stopped = ["owner", NOTICE, bar, ">", bar, "? for shortcuts   Gemini Helium · low"].join("\n");
    s.show(stopped);
    s.show(stopped);
    const named = (id: string, isInterrupted: boolean): JsonRecord => ({
      [wireNames.requestId]: id,
      response: { interrupted: isInterrupted },
    });
    expect(replies()).toMatchObject([named("idle", false), named("one", true), named("two", true)]);
    expect(s.frames.filter((f) => f.type === "result")).toHaveLength(1);
  } finally {
    await s.close();
  }
});
