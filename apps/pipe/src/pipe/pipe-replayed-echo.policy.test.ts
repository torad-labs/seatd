import { describe, expect, test } from "bun:test";
import { replayedEchoOf } from "./pipe-replayed-echo.policy.ts";

/*
 * The identity an echo is remembered under is the one a JSON reader takes the whole line to give. A line that is not
 * complete, is not marked a replay, or gives no identity is remembered as nothing.
 */

const ESCAPED_MARK = ["is", "0052eplay"].join("\\u");
const ESCAPED_UUID = ["", "0075uid"].join("\\u");

describe("the identity of a replayed echo", () => {
  test.each([
    { name: "its uuid", line: '{"type":"user","uuid":"b-1","isReplay":true}', echo: "b-1" },
    { name: "its uuid, the mark first", line: '{"isReplay" : true ,"uuid":"b-1"}', echo: "b-1" },
    {
      name: "its uuid, the mark spelled with an escape",
      line: `{"${ESCAPED_MARK}":true,"uuid":"b-1"}`,
      echo: "b-1",
    },
    { name: "its uuid decoded", line: '{"uuid":"b\\u002d1","isReplay":true}', echo: "b-1" },
    { name: "the last uuid of two", line: '{"uuid":"a-1","uuid":"b-1","isReplay":true}', echo: "b-1" },
    {
      name: "the last uuid of two, the second spelled with an escape",
      line: `{"uuid":"a-1","${ESCAPED_UUID}":"b-1","isReplay":true}`,
      echo: "b-1",
    },
    {
      name: "none when the last mark of two is false",
      line: '{"uuid":"b-1","isReplay":true,"isReplay":false}',
      echo: undefined,
    },
    {
      name: "its uuid when the last mark of two is true",
      line: '{"uuid":"b-1","isReplay":false,"isReplay":true}',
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
      line: '{"isReplay":true,"uuid":"bad\\q"}',
      echo: undefined,
    },
    { name: "none when its uuid is empty", line: '{"uuid":"","isReplay":true}', echo: undefined },
    { name: "none when it has no uuid", line: '{"type":"user","isReplay":true}', echo: undefined },
    { name: "none when its uuid is no string", line: '{"uuid":7,"isReplay":true}', echo: undefined },
    { name: "none when the mark is false", line: '{"uuid":"b-1","isReplay":false}', echo: undefined },
    { name: "none when the mark is a string", line: '{"uuid":"b-1","isReplay":"true"}', echo: undefined },
    {
      name: "none when the mark is only nested",
      line: '{"uuid":"b-1","message":{"isReplay":true}}',
      echo: undefined,
    },
    {
      name: "none when the mark is only named in text",
      line: '{"uuid":"b-1","text":"\\"isReplay\\":true"}',
      echo: undefined,
    },
    { name: "none when the line has no mark", line: '{"type":"user","uuid":"b-1"}', echo: undefined },
  ])("is $name", ({ line, echo }) => {
    expect(replayedEchoOf(line)).toBe(echo);
  });
});
