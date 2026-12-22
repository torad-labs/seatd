import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { asked, openDesktop, RUNNING, TURN, told, turnEnded, user } from "./_desktop-session.ts";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  fieldOfFirst,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";

/* A turn ends once and answers the message it ran, and a Stop reaches the turn it was pressed for and no other. */

test("a turn after one that was cut is not said to be cut", async () => {
  const session = await openDesktop();
  await told(session, [
    makeFact("open", "turnOpened", { payload: RUNNING }),
    makeFact("call", "toolStarted", { payload: { call: "c1", tool: "Bash", turn: TURN } }),
    makeFact("lost", "toolEnded", { payload: { call: "c1", result: "lost" } }),
    turnEnded({ status: "interrupted" }),
  ]);
  const next = await told(session, [
    makeFact("open2", "turnOpened", { payload: { turn: "1:t2", opener: null } }),
    turnEnded({ turn: "1:t2", opener: null, status: "interrupted" }),
  ]);
  expect(next.find((frame) => frame.type === "result")?.terminal_reason).toBe("aborted_streaming");
});

test("a Stop before the turn opens interrupts the turn of the message it reached, once, and no later one", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  const stop = await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  expect(fieldOfFirst(stop.frames, "response", "subtype")).toBe("success");
  expect(stop.actions).toEqual([]);
  await session.onClient(user("u-2"));
  const opened = await session.onStream(factEvent(makeFact("o1", "turnOpened", { payload: RUNNING }), 1));
  expect(requireAction(opened.actions)).toMatchObject({ name: "interrupt", payload: { turn: TURN } });
  await told(session, [turnEnded({ status: "interrupted" })]);
  const later = await session.onStream(
    factEvent(makeFact("o2", "turnOpened", { payload: { turn: "1:t2", opener: "u-2" } }), 2),
  );
  expect(later.actions).toEqual([]);
});

test("a Stop still holds for a message given to the program that replaces the one it was sent to", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  await told(session, [makeFact("r", "input", { payload: { input: "u-1", status: "requeued" } })]);
  expect((await session.replace(2, DESKTOP_FULL_CATALOG)).frames).toEqual([]);
  const payload = { turn: "2:t1", opener: "u-1" };
  const opened = await session.onStream(
    factEvent(makeFact("o1", "turnOpened", { generation: 2, payload }), 1),
  );
  expect(requireAction(opened.actions)).toMatchObject({ name: "interrupt", payload: { turn: "2:t1" } });
});

test("a Stop before the turn opens interrupts a turn of the program's own that takes the message in", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(user("u-2"));
  await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  const own = makeFact("o1", "turnOpened", { payload: { turn: TURN, opener: null } });
  expect((await session.onStream(factEvent(own, 1))).actions).toEqual([]);
  const taken = (input: string): AdapterFact =>
    makeFact(input, "input", { payload: { input, status: "absorbed", turn: TURN } });
  const first = await session.onStream(factEvent(taken("u-1"), 2));
  expect(requireAction(first.actions)).toMatchObject({ name: "interrupt", payload: { turn: TURN } });
  // The turn is being stopped already, so the second message it takes stops nothing more.
  expect((await session.onStream(factEvent(taken("u-2"), 2))).actions).toEqual([]);
});

test("a message its turn gave back is answered by the turn that runs it, and by no other", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  const first = await told(session, [
    makeFact("o1", "turnOpened", { payload: RUNNING }),
    makeFact("r", "input", { payload: { input: "u-1", status: "requeued" } }),
    turnEnded({ status: "requeued" }),
  ]);
  expect(first.filter((frame) => frame.type === "result")).toEqual([]);
  expect(first.at(-1)?.state).toBe("idle");
  const again = { turn: "1:t2", opener: "u-1" };
  const second = await told(session, [
    makeFact("o2", "turnOpened", { payload: again }),
    turnEnded({ ...again, status: "succeeded", reply: "done" }),
  ]);
  const answers = second.filter((frame) => frame.type === "result").map((frame) => frame.user_message_uuid);
  expect(answers).toEqual(["u-1"]);
});

test("a message given back and sent to the program again is lost with it", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await told(session, [
    makeFact("r", "input", { payload: { input: "u-1", status: "requeued" } }),
    makeFact("d", "input", { payload: { input: "u-1", status: "dispatched" } }),
  ]);
  const frames = parseFrames((await session.replace(2, DESKTOP_FULL_CATALOG)).frames);
  expect(frames.map((frame) => frame.user_message_uuid)).toEqual(["u-1"]);
});

test("a turn that was ended does not end the one after it when its ending is said again", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(user("u-2"));
  const next = { turn: "1:t2", opener: "u-2" };
  await told(session, [
    makeFact("o1", "turnOpened", { payload: RUNNING }),
    turnEnded({ status: "succeeded", reply: "one" }),
    makeFact("o2", "turnOpened", { payload: next }),
  ]);
  expect(await told(session, [turnEnded({ status: "succeeded", reply: "one" })])).toEqual([]);
  const ended = await told(session, [turnEnded({ ...next, status: "succeeded", reply: "two" })]);
  expect(ended.find((frame) => frame.type === "result")?.user_message_uuid).toBe("u-2");
});

test("a Stop pressed again on the open turn is not sent a second time for the message it takes in", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  await told(session, [makeFact("o1", "turnOpened", { payload: { turn: TURN, opener: null } })]);
  expect((await session.onClient(asked("stop-2", { subtype: "interrupt" }))).actions).toHaveLength(1);
  const payload = { input: "u-1", status: "absorbed", turn: TURN };
  expect((await session.onStream(factEvent(makeFact("i", "input", { payload }), 2))).actions).toEqual([]);
});

test("a Stop does not reach the open turn for a message an ended turn is said to have taken", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  await told(session, [
    makeFact("o1", "turnOpened", { payload: { turn: TURN, opener: null } }),
    turnEnded({ opener: null, status: "succeeded", reply: "one" }),
    makeFact("o2", "turnOpened", { payload: { turn: "1:t2", opener: null } }),
  ]);
  const payload = { input: "u-1", status: "absorbed", turn: TURN };
  expect((await session.onStream(factEvent(makeFact("i", "input", { payload }), 2))).actions).toEqual([]);
});

test("a turn whose message the program refused says why, when its ending does not", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  const refused = { input: "u-1", status: "dropped", turn: TURN, reason: "refused by agy" };
  const frames = await told(session, [
    makeFact("o1", "turnOpened", { payload: RUNNING }),
    makeFact("i", "input", { payload: refused }),
    turnEnded({ status: "failed" }),
  ]);
  const results = frames.filter((frame) => frame.type === "result");
  expect(results.map((frame) => [frame.user_message_uuid, frame.is_error, frame.result])).toEqual([
    ["u-1", true, "refused by agy"],
  ]);
});
