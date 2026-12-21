import { describe, expect, test } from "bun:test";
import { createProgram, createSeat, handed, settle } from "./_pipe-watch-seat.ts";

/*
 * An echo that pays for a message Desktop sent is remembered by the identity its whole line gives, as a JSON reader
 * reads it, and never by a name the line only shows first. So a later echo under that first-shown name is a turn of
 * its own, and the paid echo shown again is history. Every case reads the whole of what Desktop was handed, in order,
 * up to a line the newest program writes last.
 */

const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';
const EARLIER_RESULT = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const EARLIER = `{"type":"result","subtype":"success","uuid":"${EARLIER_RESULT}"}`;
const MESSAGE = "0d1e2f30-0000-4000-8000-0000000000a1";
const OTHER_MESSAGE = "0d1e2f30-0000-4000-8000-0000000000f6";
const BODY = '"message":{"role":"user","content":"hello"}';
const UNNAMED = `{"type":"user",${BODY}}`;
const NAMED = `{"type":"user","uuid":"${MESSAGE}",${BODY}}`;
const TWICE_NAMED = `{"type":"user","uuid":"${MESSAGE}","uuid":"${OTHER_MESSAGE}","isReplay":true,${BODY}}`;
const ESCAPED_NAME = ["", "0075uid"].join("\\u");
const ESCAPED_MARK = ["is", "0052eplay"].join("\\u");
const PEER = `{"type":"user","uuid":"${OTHER_MESSAGE}","isReplay":true,"message":{"role":"user","content":"peer"}}`;

/** An echo of the message that shows `OTHER_MESSAGE` as its first `uuid` and then names its own in `rest`. */
function shadowed(rest: string): string {
  return `{"type":"user","uuid":"${OTHER_MESSAGE}",${rest},"isReplay":true,${BODY}}`;
}

describe.each([
  { name: "names its own uuid after another", echo: shadowed(`"uuid":"${MESSAGE}"`) },
  {
    name: "names its own uuid after another, spelled with an escape",
    echo: shadowed(`"${ESCAPED_NAME}":"${MESSAGE}"`),
  },
  { name: "names no uuid a JSON reader takes, after another", echo: shadowed('"uuid":7') },
])("an echo paying for a message sent without a uuid that $name", ({ echo }) => {
  test("is not remembered by the first: a later echo under that name is a turn, closed for Desktop once", async () => {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    seat.admit(UNNAMED);
    first.say(echo);
    first.say(EARLIER);
    first.say(PEER);
    first.say(EARLIER);
    seat.attach(second);
    first.stop();
    second.say(INIT_LINE);
    const closed = [echo, EARLIER, PEER, EARLIER, "stopped", "idle", INIT_LINE];
    expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
    second.stop();
  });
});

describe.each([
  {
    name: "a message sent without a uuid, naming its own after another",
    sent: UNNAMED,
    echo: shadowed(`"uuid":"${MESSAGE}"`),
  },
  { name: "a message sent under a uuid, naming another after it", sent: NAMED, echo: TWICE_NAMED },
])("an echo paying for $name", ({ sent, echo }) => {
  test("is history when its program shows it again while it drains: nothing is added", async () => {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    seat.admit(sent);
    first.say(echo);
    first.say(EARLIER);
    await settle();
    seat.attach(second);
    first.say(echo);
    first.say(EARLIER);
    first.stop();
    second.say(INIT_LINE);
    expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([echo, EARLIER, echo, EARLIER, INIT_LINE]);
    second.stop();
  });
});

test("an echo that pays for a message sent without a uuid, its mark spelled with an escape, ends the wait for it", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const echo = `{"type":"user","uuid":"${MESSAGE}","${ESCAPED_MARK}":true,${BODY}}`;
  seat.attach(first);
  seat.admit(UNNAMED);
  first.say(echo);
  first.say(EARLIER);
  first.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([echo, EARLIER, INIT_LINE]);
  expect(seat.isTurnOpen()).toBe(false);
  first.stop();
});
