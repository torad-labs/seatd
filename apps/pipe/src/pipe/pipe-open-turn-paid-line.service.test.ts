import { describe, expect, test } from "bun:test";
import { createProgram, createSeat, handed, settle } from "./_pipe-watch-seat.ts";

/*
 * A line that pays for a queued message without being that message's echo. Such a line is remembered as nothing, so
 * the message's real echo, when its turn runs, is a turn of its own: a result shown again does not take it back, and
 * Desktop is told it stopped when its program is replaced. And only the seat's own replayed user line pays for a
 * message sent without a uuid. Every case reads the whole of what Desktop was handed, in order, up to a line the
 * newest program writes last.
 */

const ASSISTANT_LINE = '{"type":"assistant","message":{"role":"assistant","content":[]},"session_id":"s-1"}';
const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';
const EARLIER_RESULT = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const EARLIER = `{"type":"result","subtype":"success","uuid":"${EARLIER_RESULT}"}`;
const MESSAGE = "0d1e2f30-0000-4000-8000-0000000000a1";
const OTHER_MESSAGE = "0d1e2f30-0000-4000-8000-0000000000f6";
const BODY = '"message":{"role":"user","content":"hello"}';
const UNNAMED = `{"type":"user",${BODY}}`;
const NAMED = `{"type":"user","uuid":"${MESSAGE}",${BODY}}`;
const REAL_ECHO = `{"type":"user","uuid":"${MESSAGE}","isReplay":true,${BODY}}`;
const ESCAPED_MARK = `"${["is", "0052eplay"].join("\\u")}":true`;
const ESCAPED_SIDECHAIN = `"${["is", "0053idechain"].join("\\u")}":true`;
const ESCAPED_PARENT = `"${["parent_tool_use_", "0069d"].join("\\u")}":"child"`;

/** A line that shows the message's name first and then `rest`, ended or not as `rest` leaves it. */
function underItsName(rest: string): string {
  return `{"type":"user","uuid":"${MESSAGE}",${rest}`;
}

describe.each([
  { name: "is not ended", line: underItsName('"isReplay":true') },
  { name: "carries a mark no JSON reader takes", line: underItsName('"isReplay":trueX}') },
  { name: "says it is no replay", line: underItsName('"isReplay":false}') },
  { name: "takes its mark back", line: underItsName('"isReplay":true,"isReplay":false}') },
  {
    name: "is a subagent's by a sidechain mark",
    line: underItsName(`"isReplay":true,${ESCAPED_SIDECHAIN}}`),
  },
  { name: "is a subagent's by a parent", line: underItsName(`"isReplay":true,${ESCAPED_PARENT}}`) },
  {
    name: "is a subagent's by an empty parent",
    line: underItsName('"isReplay":true,"parent_tool_use_id":""}'),
  },
  { name: "names another type after its first", line: underItsName('"isReplay":true,"type":"assistant"}') },
  { name: "names no uuid a JSON reader takes, after it", line: underItsName('"uuid":7,"isReplay":true}') },
  { name: "names an empty uuid after it", line: underItsName('"uuid":"","isReplay":true}') },
  { name: "names another message after it", line: underItsName(`"uuid":"${OTHER_MESSAGE}",${BODY}}`) },
])("a line under a queued message's name that $name", ({ line }) => {
  test("is not remembered as its echo: the message's turn is a turn, closed for Desktop once", async () => {
    const seat = createSeat();
    const first = createProgram(1);
    const second = createProgram(2);
    seat.attach(first);
    first.say(ASSISTANT_LINE);
    // The turn runs before the message comes: the message waits behind it.
    await settle();
    seat.admit(NAMED);
    first.say(line);
    first.say(EARLIER);
    first.say(REAL_ECHO);
    first.say(EARLIER);
    seat.attach(second);
    first.stop();
    second.say(INIT_LINE);
    const closed = [ASSISTANT_LINE, line, EARLIER, REAL_ECHO, EARLIER, "stopped", "idle", INIT_LINE];
    expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
    second.stop();
  });
});

describe.each([
  { name: "a sidechain mark", fields: ESCAPED_SIDECHAIN },
  { name: "a parent", fields: ESCAPED_PARENT },
  { name: "another type named after its first", fields: '"type":"assistant"' },
])(
  "a replayed line with its mark spelled with an escape that is not the seat's own, by $name,",
  ({ fields }) => {
    test("does not pay for a message sent without a uuid: the message is still owed its turn", async () => {
      const seat = createSeat();
      const first = createProgram(1);
      const second = createProgram(2);
      const line = `{"type":"user","uuid":"${OTHER_MESSAGE}",${ESCAPED_MARK},${fields},${BODY}}`;
      seat.attach(first);
      first.say(ASSISTANT_LINE);
      // The turn runs before the message comes: the message waits behind it.
      await settle();
      seat.admit(UNNAMED);
      first.say(line);
      first.say(EARLIER);
      await settle();
      expect(seat.isTurnOpen()).toBe(true);
      seat.attach(second);
      first.stop();
      second.say(INIT_LINE);
      const closed = [ASSISTANT_LINE, line, EARLIER, "stopped", "idle", INIT_LINE];
      expect(handed(await seat.linesThrough(INIT_LINE))).toEqual(closed);
      second.stop();
    });
  },
);
