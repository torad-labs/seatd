import { expect, test } from "bun:test";
import { createProgram, createSeat, handed, settle } from "./_pipe-watch-seat.ts";
import { shownEchoOfFrame } from "./pipe-replayed-echo.policy.ts";

/*
 * Child stdout lines are decoded once as whole JSON objects, using the same own-frame rules across turn opening,
 * pending-message payment, echo recording, and result attribution (#461). Malformed, subagent, sidechain, or
 * shadowed-key lines never open a turn or consume a queued message prematurely.
 */

const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';
const RESULT_1 = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const MESSAGE_A = "0d1e2f30-0000-4000-8000-0000000000a1";
const MESSAGE_B = "0d1e2f30-0000-4000-8000-0000000000b2";
const BODY = '"message":{"role":"user","content":"hello"}';
const SENT_A = `{"type":"user","uuid":"${MESSAGE_A}",${BODY}}`;
const SENT_B = `{"type":"user","uuid":"${MESSAGE_B}",${BODY}}`;
const ESCAPED_SIDECHAIN = `"${["is", "0053idechain"].join("\\u")}":true`;
const ESCAPED_PARENT = `"${["parent_tool_use_", "0069d"].join("\\u")}":"child"`;
const ESCAPED_OWNER = `"${["user_message_", "0075uid"].join("\\u")}"`;

test("malformed and non-own turn lines pass through without opening an idle seat", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  seat.attach(first);
  for (const { name, line } of [
    { name: "truncated assistant JSON", line: '{"type":"assistant","message":{' },
    { name: "assistant with empty parent id", line: '{"type":"assistant","parent_tool_use_id":""}' },
    { name: "assistant with numeric parent id", line: '{"type":"assistant","parent_tool_use_id":0}' },
    { name: "assistant with escaped parent id", line: `{"type":"assistant",${ESCAPED_PARENT}}` },
    { name: "assistant with escaped sidechain", line: `{"type":"assistant",${ESCAPED_SIDECHAIN}}` },
    { name: "assistant shadowing type to system", line: '{"type":"assistant","type":"system"}' },
    { name: "stream_event with empty parent id", line: '{"type":"stream_event","parent_tool_use_id":""}' },
  ]) {
    first.say(line);
    expect((await seat.linesThrough(line)).at(-1), name).toBe(line);
    expect(seat.isTurnOpen(), name).toBe(false);
  }
  first.stop();
});

const RESULT_2 = "271fd683-d1cd-4f1a-aecf-c8526ab09320";

test("a result naming its owner via an escaped user_message_uuid key pays that queued message, not the first", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  seat.attach(first);
  seat.admit(SENT_A);
  seat.admit(SENT_B);
  const ownedByB = `{"type":"result","subtype":"success","uuid":"${RESULT_1}",${ESCAPED_OWNER}:"${MESSAGE_B}"}`;
  const ownedByA = `{"type":"result","subtype":"success","uuid":"${RESULT_2}","user_message_uuid":"${MESSAGE_A}"}`;
  first.say(ownedByB);
  await seat.linesThrough(ownedByB);
  expect(seat.isTurnOpen()).toBe(true);
  first.say(ownedByA);
  first.say(INIT_LINE);
  await seat.linesThrough(INIT_LINE);
  expect(seat.isTurnOpen()).toBe(false);
  first.stop();
});

test("an admitted empty-uuid user message is paid by its echo and closes cleanly on result without phantom stop", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  const sentEmpty = `{"type":"user","uuid":"",${BODY}}`;
  const echoEmpty = `{"type":"user","uuid":"","isReplay":true,${BODY}}`;
  expect(shownEchoOfFrame({ type: "user", uuid: "" }, "")).toBeUndefined();
  expect(shownEchoOfFrame({ type: "user", uuid: "", isReplay: true }, "")).toBeUndefined();
  const legacyResult = '{"type":"result","subtype":"success"}';
  seat.attach(first);
  seat.admit(sentEmpty);
  first.say(echoEmpty);
  first.say(legacyResult);
  await settle();
  expect(seat.isTurnOpen()).toBe(false);
  seat.attach(second);
  first.stop();
  second.say(INIT_LINE);
  expect(handed(await seat.linesThrough(INIT_LINE))).toEqual([echoEmpty, legacyResult, INIT_LINE]);
  second.stop();
});
