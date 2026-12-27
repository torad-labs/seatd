import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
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

test("absorption can stop only the live autonomous turn, and only if it has no stop already", async () => {
  for (const [when, repeat, absorbed] of [
    ["live", 0, 1],
    ["second stop", 1, 0],
    ["after end", 0, 0],
  ] as const) {
    const session = await openDesktop();
    await session.onClient(user("u-1"));
    if (when === "live") {
      await session.onClient(user("u-2"));
    }
    await session.onClient(asked("stop-1", { subtype: "interrupt" }));
    const own = makeFact("o1", "turnOpened", { payload: { turn: TURN, opener: null } });
    expect((await session.onStream(factEvent(own, 1))).actions, when).toEqual([]);
    let sent = 0;
    if (when === "second stop") {
      sent = (await session.onClient(asked("stop-2", { subtype: "interrupt" }))).actions.length;
    }
    if (when === "after end") {
      await told(session, [
        turnEnded({ opener: null, status: "succeeded", reply: "one" }),
        makeFact("o2", "turnOpened", { payload: { turn: "1:t2", opener: null } }),
      ]);
    }
    expect(sent, when).toBe(repeat);
    const taken = (input: string): AdapterFact =>
      makeFact(input, "input", { payload: { input, status: "absorbed", turn: TURN } });
    const first = await session.onStream(factEvent(taken("u-1"), 2));
    expect(first.actions, when).toHaveLength(absorbed);
    for (const action of first.actions) {
      expect(requireAction([action]), when).toMatchObject({ name: "interrupt", payload: { turn: TURN } });
    }
    expect((await session.onStream(factEvent(taken("u-2"), 2))).actions, when).toEqual([]);
  }
});

test("a message its turn gave back is answered by the turn that runs it, and by no other", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  const first = await told(session, [
    makeFact("o1", "turnOpened", { payload: RUNNING }),
    makeFact("r", "input", { payload: { input: "u-1", status: "requeued" } }),
    turnEnded({ status: "requeued" }),
  ]);
  const again = { turn: "1:t2", opener: "u-1" };
  const second = await told(session, [
    makeFact("o2", "turnOpened", { payload: again }),
    turnEnded({ ...again, status: "succeeded", reply: "done" }),
  ]);
  // To Desktop the two are one turn: it starts, runs and ends once.
  const heard = ({ type, state, user_message_uuid: uuid }: Fields): unknown => state ?? uuid ?? type;
  expect(first.map(heard)).toEqual(["user", "running", "started"]);
  expect(second.map(heard)).toEqual(["assistant", "u-1", "idle"]);
});

const LEFT: readonly {
  readonly status: string;
  readonly errors: readonly string[];
  readonly reason?: string;
}[] = [
  { status: "withdrawn", errors: ["[ede_diagnostic] interrupted"], reason: "stopped" },
  { status: "dropped", errors: ["The message was dropped before a turn ran it: no agy"], reason: "no agy" },
  { status: "uncertain", errors: ["The program was lost before it said whether it took this message."] },
];

test("a requeued message left without a turn gets one final result and returns Desktop to idle", async () => {
  for (const { status, errors, reason } of LEFT) {
    const session = await openDesktop();
    await session.onClient(user("u-1"));
    await session.onClient(user("u-2"));
    await told(session, [
      makeFact("o1", "turnOpened", { payload: RUNNING }),
      makeFact("r", "input", { payload: { input: "u-1", status: "requeued", turn: TURN } }),
      turnEnded({ status: "requeued" }),
    ]);
    const other = makeFact("u-2", "input", {
      payload: { input: "u-2", status: "withdrawn", reason: "stopped" },
    });
    const unrun = await told(session, [other]);
    expect(
      unrun.map((frame) => frame.user_message_uuid ?? frame.state),
      status,
    ).toEqual(["u-2"]);
    const left = makeFact("x", "input", { payload: { input: "u-1", status, ...(reason && { reason }) } });
    const frames = await told(session, [left]);
    expect(
      frames.map((frame) => frame.user_message_uuid ?? frame.state),
      status,
    ).toEqual(["u-1", "idle"]);
    expect(frames[0], status).toMatchObject({ errors });
    expect(await told(session, [left]), status).toEqual([]);
  }
});

test("a message lost in a turn another opened is shown there, and its turn's result answers it", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(user("u-2"));
  await told(session, [makeFact("o1", "turnOpened", { payload: RUNNING })]);
  const lost = makeFact("x", "input", { payload: { input: "u-2", status: "uncertain", turn: TURN } });
  const frames = await told(session, [lost, turnEnded({ status: "lost", unconfirmed: ["u-2"] })]);
  expect(frames.map((frame) => [frame.type, frame.uuid === "u-2", frame.user_message_uuid])).toEqual([
    ["user", true, undefined],
    ["result", false, "u-1"],
    ["system", false, undefined],
  ]);
  expect((await session.close()).frames).toEqual([]);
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
