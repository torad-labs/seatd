import { expect, test } from "bun:test";
import { topLevelStringOf } from "./pipe-json-field.policy.ts";

/*
 * A line's own string field read from its text, or from as much of it as has come, without parsing the rest: a name
 * written with an escape is the same name, a field nested in another value or held in a string is not the line's own,
 * and a value no JSON reader would take reads as none rather than stopping whoever reads the line.
 */

const ESCAPED_UUID = ["u", "0075id"].join("\\u");
test("only the decoded top-level string value counts, and only once complete", () => {
  for (const { name, line, value } of [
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
  ]) {
    expect(topLevelStringOf(line, "uuid"), name).toBe(value);
  }
});
