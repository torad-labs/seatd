import { expect, test } from "bun:test";
import { createProgram, createSeat, handed, settle } from "./_pipe-watch-seat.ts";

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

test("during drain a paid turn stays history until actual work follows the echo", async () => {
  const escaped = ECHO.replace("isReplay", ["is", "0052eplay"].join("\\u"));
  for (const [echo, work, extra] of [
    [ECHO, [], []],
    [escaped, [], []],
    [ECHO, [ASSISTANT_LINE], ["stopped", "idle"]],
  ] as const) {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    seat.admit(SENT);
    first.say(echo);
    first.say(EARLIER);
    await settle();
    seat.attach(second);
    const replay = [echo, ...work, EARLIER];
    for (const line of replay) {
      first.say(line);
    }
    first.stop();
    second.say(INIT_LINE);
    expect(handed(await seat.linesThrough(INIT_LINE)), replay.join(" ")).toEqual([
      echo,
      EARLIER,
      ...replay,
      ...extra,
      INIT_LINE,
    ]);
    second.stop();
  }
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

test("only a known echo with no new work can be taken back by a duplicate result", async () => {
  for (const [name, echo, after, open, settled] of [
    ["known", ECHO, [], false, []],
    ["known but running", ECHO, [RUNNING], true, ["stopped", "idle"]],
    ["new", OWN_ECHO, [], true, ["stopped", "idle"]],
    ["new and running", OWN_ECHO, [RUNNING], true, ["stopped", "idle"]],
    ["new question", OWN_ECHO, [ASKED], true, ["cancelled", "stopped", "idle"]],
  ] as const) {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    seat.admit(SENT);
    const lines = [ECHO, EARLIER, echo, ...after, EARLIER, INIT_LINE];
    for (const line of lines) {
      first.say(line);
    }
    await seat.linesThrough(INIT_LINE);
    expect(seat.isTurnOpen(), name).toBe(open);
    const expected = [true, true, false, true];
    if (!open) {
      expected.push(false);
    }
    expect(seat.openSaid().slice(0, expected.length), name).toEqual(expected);
    expect(seat.openSaid().length === expected.length || open, name).toBe(true);
    seat.attach(second);
    first.stop();
    second.say(ASSISTANT_LINE);
    expect(handed(await seat.linesThrough(ASSISTANT_LINE)), name).toEqual([
      ...lines,
      ...settled,
      ASSISTANT_LINE,
    ]);
    second.stop();
  }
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
