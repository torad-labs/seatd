import { describe, expect, test } from "bun:test";
import { replayedEchoOf } from "./pipe-replayed-echo.policy.ts";

/*
 * The identity an echo is remembered under is the one a JSON reader takes the whole line to give. A line that is not
 * complete, is not the seat's own user line, is not marked a replay, or gives no identity is remembered as nothing.
 */

const ESCAPED_MARK = ["is", "0052eplay"].join("\\u");
const ESCAPED_UUID = ["", "0075uid"].join("\\u");
const ESCAPED_SIDECHAIN = ["is", "0053idechain"].join("\\u");
const ESCAPED_PARENT = ["parent_tool_use_", "0069d"].join("\\u");

const ROWS: readonly { readonly name: string; readonly line: string; readonly echo: string | undefined }[] = [
  { name: "its uuid", line: '{"type":"user","uuid":"b-1","isReplay":true}', echo: "b-1" },
  {
    name: "its uuid, the mark first",
    line: '{"isReplay" : true ,"uuid":"b-1","type":"user"}',
    echo: "b-1",
  },
  {
    name: "its uuid, the mark spelled with an escape",
    line: `{"type":"user","${ESCAPED_MARK}":true,"uuid":"b-1"}`,
    echo: "b-1",
  },
  { name: "its uuid decoded", line: '{"type":"user","uuid":"b\\u002d1","isReplay":true}', echo: "b-1" },
  {
    name: "the last uuid of two",
    line: '{"type":"user","uuid":"a-1","uuid":"b-1","isReplay":true}',
    echo: "b-1",
  },
  {
    name: "the last uuid of two, the second spelled with an escape",
    line: `{"type":"user","uuid":"a-1","${ESCAPED_UUID}":"b-1","isReplay":true}`,
    echo: "b-1",
  },
  {
    name: "none when the last mark of two is false",
    line: '{"type":"user","uuid":"b-1","isReplay":true,"isReplay":false}',
    echo: undefined,
  },
  {
    name: "its uuid when the last mark of two is true",
    line: '{"type":"user","uuid":"b-1","isReplay":false,"isReplay":true}',
    echo: "b-1",
  },
  {
    name: "none when the line has not ended",
    line: '{"type":"user","uuid":"b-1","isReplay":true',
    echo: undefined,
  },
  {
    name: "none when the mark is no JSON value",
    line: '{"type":"user","uuid":"b-1","isReplay":trueX}',
    echo: undefined,
  },
  {
    name: "none when its uuid is no JSON string",
    line: '{"type":"user","isReplay":true,"uuid":"bad\\q"}',
    echo: undefined,
  },
  {
    name: "none when its uuid is empty",
    line: '{"type":"user","uuid":"","isReplay":true}',
    echo: undefined,
  },
  { name: "none when it has no uuid", line: '{"type":"user","isReplay":true}', echo: undefined },
  {
    name: "none when its uuid is no string",
    line: '{"type":"user","uuid":7,"isReplay":true}',
    echo: undefined,
  },
  {
    name: "none when the mark is false",
    line: '{"type":"user","uuid":"b-1","isReplay":false}',
    echo: undefined,
  },
  {
    name: "none when the mark is a string",
    line: '{"type":"user","uuid":"b-1","isReplay":"true"}',
    echo: undefined,
  },
  {
    name: "none when the mark is only nested",
    line: '{"type":"user","uuid":"b-1","message":{"isReplay":true}}',
    echo: undefined,
  },
  {
    name: "none when the mark is only named in text",
    line: '{"type":"user","uuid":"b-1","text":"\\"isReplay\\":true"}',
    echo: undefined,
  },
  { name: "none when the line has no mark", line: '{"type":"user","uuid":"b-1"}', echo: undefined },
  { name: "none when the line names no type", line: '{"uuid":"b-1","isReplay":true}', echo: undefined },
  {
    name: "none when the last type of two is not user",
    line: '{"type":"user","uuid":"b-1","isReplay":true,"type":"assistant"}',
    echo: undefined,
  },
  {
    name: "none when it is a sidechain's",
    line: `{"type":"user","uuid":"b-1","isReplay":true,"${ESCAPED_SIDECHAIN}":true}`,
    echo: undefined,
  },
  {
    name: "none when it has a parent tool use",
    line: `{"type":"user","uuid":"b-1","isReplay":true,"${ESCAPED_PARENT}":"t-1"}`,
    echo: undefined,
  },
  {
    name: "its uuid when its parent tool use is null",
    line: '{"type":"user","uuid":"b-1","isReplay":true,"parent_tool_use_id":null}',
    echo: "b-1",
  },
];

describe("the identity of a replayed echo", () => {
  test.each(ROWS)("is $name", ({ line, echo }) => {
    expect(replayedEchoOf(line)).toBe(echo);
  });
});
