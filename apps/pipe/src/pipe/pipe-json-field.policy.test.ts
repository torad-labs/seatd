import { describe, expect, test } from "bun:test";
import { topLevelStringOf, topLevelTrueOf } from "./pipe-json-field.policy.ts";

/*
 * A line's own fields read from its text as a JSON reader would read them, without parsing the rest: a name written
 * with an escape is the same name, a field nested in another value or held in a string is not the line's own, and a
 * value no JSON reader would take reads as none rather than stopping whoever reads the line.
 */

const ESCAPED_UUID = ["u", "0075id"].join("\\u");
const ESCAPED_MARK = ["is", "0052eplay"].join("\\u");

describe("the line's own string field", () => {
  test.each([
    { name: "is read by its name", line: '{"type":"user","uuid":"a-1"}', value: "a-1" },
    {
      name: "is read when its name is written with an escape",
      line: `{"${ESCAPED_UUID}":"a-1"}`,
      value: "a-1",
    },
    { name: "is read decoded", line: '{"uuid":"a\\u002d1"}', value: "a-1" },
    {
      name: "is not one nested in another value",
      line: '{"message":{"uuid":"inner"},"uuid":"a-1"}',
      value: "a-1",
    },
    {
      name: "is not one named inside a string",
      line: '{"text":"\\"uuid\\":\\"x\\"","uuid":"a-1"}',
      value: "a-1",
    },
    { name: "is none when the line has no such field", line: '{"type":"user"}', value: undefined },
    { name: "is none when its value is no string", line: '{"uuid":7}', value: undefined },
    {
      name: "is none when its value has an escape no JSON reader takes",
      line: '{"uuid":"bad\\q"}',
      value: undefined,
    },
    { name: "is none when its value has not come yet", line: '{"uuid":"a-', value: undefined },
  ])("$name", ({ line, value }) => {
    expect(topLevelStringOf(line, "uuid")).toBe(value);
  });
});

describe("whether the line's own field is true", () => {
  test.each([
    { name: "true", line: '{"type":"user","isReplay":true}', isTrue: true },
    {
      name: "true, its name written with an escape",
      line: `{"${ESCAPED_MARK}":true,"uuid":"a"}`,
      isTrue: true,
    },
    { name: "true after whitespace", line: '{"isReplay" : true }', isTrue: true },
    { name: "false", line: '{"isReplay":false}', isTrue: false },
    { name: "a string that says true", line: '{"isReplay":"true"}', isTrue: false },
    { name: "absent", line: '{"type":"user"}', isTrue: false },
    { name: "only nested in another value", line: '{"message":{"isReplay":true}}', isTrue: false },
    {
      name: "only named inside a string",
      line: '{"content":"isReplay","text":"\\"isReplay\\":true"}',
      isTrue: false,
    },
    { name: "written twice, the last false", line: '{"isReplay":true,"isReplay":false}', isTrue: false },
    { name: "written twice, the last true", line: '{"isReplay":false,"isReplay":true}', isTrue: true },
    { name: "not come yet", line: '{"isReplay":', isTrue: false },
  ])("$name", ({ line, isTrue }) => {
    expect(topLevelTrueOf(line, "isReplay")).toBe(isTrue);
  });
});
