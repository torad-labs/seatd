import { expect, test } from "bun:test";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { replayedEchoOfFrame } from "./pipe-replayed-echo.policy.ts";

/*
 * The identity an echo is remembered under is the one a JSON reader takes the whole line to give. A line that is not
 * complete, is not the seat's own user line, is not marked a replay, or gives no identity is remembered as nothing.
 */

const ESCAPED_MARK = ["is", "0052eplay"].join("\\u");
const ESCAPED_UUID = ["", "0075uid"].join("\\u");
const ESCAPED_SIDECHAIN = ["is", "0053idechain"].join("\\u");
const ESCAPED_PARENT = ["parent_tool_use_", "0069d"].join("\\u");

test("a real replay takes the decoded last uuid and mark, regardless of order or escapes", () => {
  for (const line of [
    '{"type":"user","uuid":"b-1","isReplay":true}',
    '{"isReplay" : true ,"uuid":"b-1","type":"user"}',
    `{"type":"user","${ESCAPED_MARK}":true,"uuid":"b-1"}`,
    '{"type":"user","uuid":"b\\u002d1","isReplay":true}',
    '{"type":"user","uuid":"a-1","uuid":"b-1","isReplay":true}',
    `{"type":"user","uuid":"a-1","${ESCAPED_UUID}":"b-1","isReplay":true}`,
    '{"type":"user","uuid":"b-1","isReplay":false,"isReplay":true}',
    '{"type":"user","uuid":"b-1","isReplay":true,"parent_tool_use_id":null}',
  ]) {
    const frame = parseJsonRecordLine(line);
    expect(frame && replayedEchoOfFrame(frame), line).toBe("b-1");
  }
});

test("reject incomplete replay frames, invalid identities and replay marks outside the seat's own user line", () => {
  for (const line of [
    '{"type":"user","uuid":"b-1","isReplay":true',
    '{"type":"user","uuid":"b-1","isReplay":trueX}',
    '{"type":"user","isReplay":true,"uuid":"bad\\q"}',
    '{"type":"user","uuid":"","isReplay":true}',
    '{"type":"user","isReplay":true}',
    '{"type":"user","uuid":7,"isReplay":true}',
    '{"type":"user","uuid":"b-1","isReplay":true,"isReplay":false}',
    '{"type":"user","uuid":"b-1","isReplay":false}',
    '{"type":"user","uuid":"b-1","isReplay":"true"}',
    '{"type":"user","uuid":"b-1","message":{"isReplay":true}}',
    '{"type":"user","uuid":"b-1","text":"\\"isReplay\\":true"}',
    '{"type":"user","uuid":"b-1"}',
    '{"uuid":"b-1","isReplay":true}',
    '{"type":"user","uuid":"b-1","isReplay":true,"type":"assistant"}',
    `{"type":"user","uuid":"b-1","isReplay":true,"${ESCAPED_SIDECHAIN}":true}`,
    `{"type":"user","uuid":"b-1","isReplay":true,"${ESCAPED_PARENT}":"t-1"}`,
  ]) {
    const frame = parseJsonRecordLine(line);
    expect(frame && replayedEchoOfFrame(frame), line).toBeUndefined();
  }
});
