import { describe, expect, test } from "bun:test";
import { createProgram, createSeat, settle } from "./_pipe-watch-seat.ts";

/*
 * What a program's history, coming by again, does to the turns Desktop is told of. A result ends a turn once. A copy
 * or a replay of it ends no turn that runs, so a turn still running when its program is replaced is closed for
 * Desktop; and a finished turn shown again, echo and result, is history, so nothing is added for it. Every case reads
 * the whole of what Desktop was handed, in order, up to a line the newest program writes last.
 */

const THIRD = 3;
const ASSISTANT_LINE = '{"type":"assistant","message":{"role":"assistant","content":[]},"session_id":"s-1"}';
const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';
const EARLIER_RESULT = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const EARLIER = `{"type":"result","subtype":"success","uuid":"${EARLIER_RESULT}"}`;
const MESSAGE = "0d1e2f30-0000-4000-8000-0000000000a1";
const SENT = `{"type":"user","uuid":"${MESSAGE}","message":{"role":"user","content":"hello"}}`;
const ECHO = `{"type":"user","uuid":"${MESSAGE}","isReplay":true,"message":{"role":"user","content":"hello"}}`;
const OWN_MESSAGE = "0d1e2f30-0000-4000-8000-0000000000b2";
const OWN_ECHO = `{"type":"user","uuid":"${OWN_MESSAGE}","isReplay":true,"message":{"role":"user","content":"peer"}}`;
const RUNNING = '{"type":"system","subtype":"session_state_changed","state":"running","session_id":"s-1"}';
const ASKED = '{"type":"control_request","request_id":"ask-1","request":{"subtype":"can_use_tool"}}';
const CANCELLED = '{"type":"control_cancel_request"';
const STOPPED = '{"type":"result","subtype":"error_during_execution","is_error":true';
const IDLE = '{"type":"system","subtype":"session_state_changed","state":"idle"';

/** Each line Desktop was handed, with the two lines the launcher adds for a stopped turn named. */
function handed(lines: readonly string[]): readonly string[] {
  return lines.map((line) => {
    if (line.startsWith(STOPPED)) {
      return "stopped";
    }
    if (line.startsWith(IDLE)) {
      return "idle";
    }
    if (line.startsWith(CANCELLED)) {
      return "cancelled";
    }
    return line;
  });
}

test("a copy of an earlier result ends no turn: the replaced program's open turn is closed for Desktop, once", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  const inCapitals = EARLIER.replace(EARLIER_RESULT, EARLIER_RESULT.toUpperCase());
  const replayed = EARLIER.replace('{"type"', '{"isReplay":true,"type"');
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  first.say(EARLIER);
  first.say(ASSISTANT_LINE);
  await settle();
  seat.attach(second);
  // The stopped program's last words repeat its earlier result. Its second turn never ended.
  first.say(inCapitals);
  first.say(replayed);
  first.stop();
  second.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([
    ASSISTANT_LINE,
    EARLIER,
    ASSISTANT_LINE,
    inCapitals,
    replayed,
    "stopped",
    "idle",
    INIT_LINE,
  ]);
  second.stop();
});

test("a replaced program that shows its finished turn again, echo and result, has nothing added", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  seat.admit(SENT);
  first.say(ECHO);
  first.say(EARLIER);
  await settle();
  seat.attach(second);
  first.say(ECHO);
  first.say(EARLIER);
  first.stop();
  second.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([ECHO, EARLIER, ECHO, EARLIER, INIT_LINE]);
  second.stop();
});

test("the program that took its place shows that finished turn again and is left idle too", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  const third = createProgram(THIRD);
  seat.attach(first);
  seat.admit(SENT);
  first.say(ECHO);
  first.say(EARLIER);
  await settle();
  first.stop();
  seat.attach(second);
  await settle();
  // A resumed conversation hands its history over: the message it took long ago, and that turn's result.
  second.say(ECHO);
  second.say(EARLIER);
  await settle();
  second.stop();
  seat.attach(third);
  third.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([ECHO, EARLIER, ECHO, EARLIER, INIT_LINE]);
  third.stop();
});

test("a finished turn shown again with its echo's mark spelled by an escape has nothing added either", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  // The same key once decoded, and one a search of the line's bytes does not find.
  const escaped = ECHO.replace("isReplay", ["is", "0052eplay"].join("\\u"));
  seat.attach(first);
  seat.admit(SENT);
  first.say(escaped);
  first.say(EARLIER);
  await settle();
  seat.attach(second);
  first.say(escaped);
  first.say(EARLIER);
  first.stop();
  second.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([escaped, EARLIER, escaped, EARLIER, INIT_LINE]);
  second.stop();
});

test("a finished turn shown again and taken back is said not open to whoever keeps the open state", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  seat.attach(first);
  seat.admit(SENT);
  first.say(ECHO);
  first.say(EARLIER);
  first.say(ECHO);
  first.say(EARLIER);
  first.say(INIT_LINE);
  await seat.linesThrough(INIT_LINE);
  // The echo, its result, the echo again, and the turn the earlier result took back.
  expect(seat.openSaid()).toEqual([true, false, true, false]);
  expect(seat.isTurnOpen()).toBe(false);
  first.stop();
});

describe.each([
  { name: "alone", after: [], settled: [] },
  { name: "and says it runs", after: [RUNNING], settled: [] },
  { name: "and asks Desktop something", after: [ASKED], settled: ["cancelled"] },
])("a turn the program starts on a message of its own, shown by an echo not seen before $name", (row) => {
  const { after, settled } = row;
  test("stays open when an earlier result comes by again, and is closed for Desktop once", async () => {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    seat.admit(SENT);
    first.say(ECHO);
    first.say(EARLIER);
    // No message of Desktop's: the program took this one from elsewhere and shows it.
    first.say(OWN_ECHO);
    for (const line of after) {
      first.say(line);
    }
    first.say(EARLIER);
    first.say(INIT_LINE);
    await seat.linesThrough(INIT_LINE);
    expect(seat.isTurnOpen()).toBe(true);
    seat.attach(second);
    first.stop();
    second.say(ASSISTANT_LINE);
    const closed = [ECHO, EARLIER, OWN_ECHO, ...after, EARLIER, INIT_LINE, ...settled, "stopped", "idle"];
    expect(handed(await seat.linesThrough(ASSISTANT_LINE))).toEqual([...closed, ASSISTANT_LINE]);
    second.stop();
  });
});

test("an echo seen before is no history once the program says it runs: the turn is closed for Desktop, once", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  seat.admit(SENT);
  first.say(ECHO);
  first.say(EARLIER);
  first.say(ECHO);
  first.say(RUNNING);
  first.say(EARLIER);
  first.say(INIT_LINE);
  await seat.linesThrough(INIT_LINE);
  expect(seat.isTurnOpen()).toBe(true);
  seat.attach(second);
  first.stop();
  second.say(ASSISTANT_LINE);
  const closed = [ECHO, EARLIER, ECHO, RUNNING, EARLIER, INIT_LINE, "stopped", "idle", ASSISTANT_LINE];
  expect(handed(await seat.linesThrough(ASSISTANT_LINE))).toEqual(closed);
  second.stop();
});

test("work after a replayed echo is a turn: an earlier result coming by again leaves it to be closed, once", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  seat.admit(SENT);
  first.say(ECHO);
  first.say(EARLIER);
  await settle();
  seat.attach(second);
  first.say(ECHO);
  first.say(ASSISTANT_LINE);
  first.say(EARLIER);
  first.stop();
  second.say(INIT_LINE);
  const closed = [ECHO, EARLIER, ECHO, ASSISTANT_LINE, EARLIER, "stopped", "idle", INIT_LINE];
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
  second.stop();
});

test("a result first seen while its program drains is one the program after it cannot end a turn with", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  const third = createProgram(THIRD);
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  await settle();
  seat.attach(second);
  // The stopped program's turn ends on its own while it drains: nothing is added for it.
  first.say(EARLIER);
  first.stop();
  second.say(ASSISTANT_LINE);
  second.say(EARLIER);
  second.stop();
  seat.attach(third);
  third.say(INIT_LINE);
  const closed = [ASSISTANT_LINE, EARLIER, ASSISTANT_LINE, EARLIER, "stopped", "idle", INIT_LINE];
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
  third.stop();
});
