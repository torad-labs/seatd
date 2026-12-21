import { describe, expect, test } from "bun:test";
import { createProgram, createSeat, handed, settle } from "./_pipe-watch-seat.ts";

/*
 * What a user line a program writes while its turn runs is taken for. Only a line whose own mark says it shows a
 * message again is an echo, and only an echo is remembered: shown again later, its turn is history. A line that
 * cannot be read, or that only holds the mark's name, stops nothing and is remembered as nothing. Every case reads
 * the whole of what Desktop was handed, in order, up to a line the newest program writes last.
 */

const ASSISTANT_LINE = '{"type":"assistant","message":{"role":"assistant","content":[]},"session_id":"s-1"}';
const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';
const EARLIER_RESULT = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const EARLIER = `{"type":"result","subtype":"success","uuid":"${EARLIER_RESULT}"}`;
const OWN_MESSAGE = "0d1e2f30-0000-4000-8000-0000000000b2";
const OWN_ECHO = `{"type":"user","uuid":"${OWN_MESSAGE}","isReplay":true,"message":{"role":"user","content":"peer"}}`;
const TOOL_RESULT = "0d1e2f30-0000-4000-8000-0000000000d4";
const LATER_MESSAGE = "0d1e2f30-0000-4000-8000-0000000000e5";
const LATER_ECHO = OWN_ECHO.replace(OWN_MESSAGE, LATER_MESSAGE);
const UNENDED = `{"type":"user","uuid":"${LATER_MESSAGE}","isReplay":true`;
const TWICE_NAMED = `{"type":"user","uuid":"${OWN_MESSAGE}","uuid":"${LATER_MESSAGE}","isReplay":true}`;
const ESCAPED_SECOND_NAME = TWICE_NAMED.replace(',"uuid"', `,"${["", "0075uid"].join("\\u")}"`);
const NAMELESS = '{"type":"user","uuid":"","isReplay":true,"message":{"role":"user","content":"one"}}';

const SIDECHAIN_REPLAY = `"isReplay":true,"${["is", "0053idechain"].join("\\u")}":true`;
const PARENTED_REPLAY = `"isReplay":true,"${["parent_tool_use_", "0069d"].join("\\u")}":"child"`;

/** A user line the program writes mid-turn that is no echo of a message: a tool's result, with `fields` added. */
function toolResult(fields: string): string {
  return `{"type":"user","uuid":"${TOOL_RESULT}",${fields}}`;
}

test("an echo whose identity cannot be read mid-turn stops nothing: the lines after it still reach Desktop", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const unreadable = '{"type":"user","isReplay":true,"uuid":"bad\\q"}';
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  first.say(unreadable);
  first.say(EARLIER);
  first.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([
    ASSISTANT_LINE,
    unreadable,
    EARLIER,
    INIT_LINE,
  ]);
  first.stop();
});

describe.each([
  { name: "holds the mark's name in its text", line: toolResult('"content":"isReplay"') },
  { name: "holds the mark in a nested object", line: toolResult('"message":{"isReplay":true}') },
  { name: "says it is no replay", line: toolResult('"isReplay":false') },
  { name: "is a subagent's by a sidechain mark spelled with an escape", line: toolResult(SIDECHAIN_REPLAY) },
  { name: "is a subagent's by a parent named with an escape", line: toolResult(PARENTED_REPLAY) },
  { name: "names another type after its first", line: toolResult('"isReplay":true,"type":"assistant"') },
])("a mid-turn user line that is no echo and $name", ({ line }) => {
  test("is not remembered as one: a message later shown under its identity is a turn, closed for Desktop once", async () => {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    const shown = OWN_ECHO.replace(OWN_MESSAGE, TOOL_RESULT);
    seat.attach(first);
    first.say(ASSISTANT_LINE);
    first.say(line);
    first.say(EARLIER);
    first.say(shown);
    first.say(EARLIER);
    seat.attach(second);
    first.stop();
    second.say(INIT_LINE);
    const closed = [ASSISTANT_LINE, line, EARLIER, shown, EARLIER, "stopped", "idle", INIT_LINE];
    expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
    second.stop();
  });
});

test("an echo first shown mid-turn with its mark spelled by an escape is remembered: shown again, nothing is added", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  const escaped = OWN_ECHO.replace("isReplay", ["is", "0052eplay"].join("\\u"));
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  first.say(escaped);
  first.say(EARLIER);
  await settle();
  seat.attach(second);
  first.say(escaped);
  first.say(EARLIER);
  first.stop();
  second.say(INIT_LINE);
  const shownAgain = [ASSISTANT_LINE, escaped, EARLIER, escaped, EARLIER, INIT_LINE];
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(shownAgain);
  second.stop();
});

describe.each([
  { name: "a line that began like its echo and never ended", earlier: UNENDED, echo: LATER_ECHO },
  { name: "a line whose mark is no JSON value", earlier: `${UNENDED}X}`, echo: LATER_ECHO },
  { name: "an echo of another message, when it names that one first", earlier: OWN_ECHO, echo: TWICE_NAMED },
  {
    name: "an echo of another message, its own name spelled by an escape",
    earlier: OWN_ECHO,
    echo: ESCAPED_SECOND_NAME,
  },
  { name: "another echo that names no identity", earlier: NAMELESS, echo: NAMELESS.replace("one", "two") },
])("an echo first shown after $name", ({ earlier, echo }) => {
  test("is a turn, not history: a copy of the earlier result leaves it to be closed for Desktop, once", async () => {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    first.say(earlier);
    first.say(EARLIER);
    first.say(echo);
    first.say(EARLIER);
    seat.attach(second);
    first.stop();
    second.say(INIT_LINE);
    const closed = [earlier, EARLIER, echo, EARLIER, "stopped", "idle", INIT_LINE];
    expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
    second.stop();
  });
});
