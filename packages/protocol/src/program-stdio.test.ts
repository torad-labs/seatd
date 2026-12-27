import { expect, test } from "bun:test";
import { programInput } from "./program-stdio.ts";

test("structured input, raw text and immediate EOF are distinct", () => {
  const args = { text: "hello", other: true };
  expect(programInput({}, args, []).stdin).toBe('{"text":"hello","other":true}\n');
  expect(programInput({ stdin: "json", argv: ["text"] }, args, [])).toEqual({
    argv: ["hello"], env: {}, stdin: '{"text":"hello","other":true}\n',
  });
  expect(programInput({ stdin: { field: "text" } }, args, []).stdin).toBe("hello");
  expect(programInput({ stdin: "none" }, args, []).stdin).toBe("");
});

test("environment destinations cannot override seat authority, containment, loaders or host policy", () => {
  for (const key of [
    "LD_PRELOAD", "DYLD_LIBRARY_PATH", "BASH_FUNC_f", "SEATD_ROOT", "SEATD_SEAT_TOKEN", "SEATD_BROKER_FD",
    "PROGRAM_CLIENT", "PROGRAM_SNAPSHOT", "HOME", "PATH", "PATH=/tmp", "NODE_OPTIONS", "PRIVATE_NAME", "X\0Y",
  ]) {
    expect(() => programInput({ env: { [key]: "field" } }, { field: "value" }, ["PRIVATE_*"])).toThrow("denied");
  }
});

test("missing, inherited or non-string inputs and invalid OS strings never turn into launch words", () => {
  for (const value of [null, 12, false, {}, "broken\0word"]) {
    expect(() => programInput({ argv: ["field"] }, { field: value }, [])).toThrow();
    expect(() => programInput({ env: { FIELD: "field" } }, { field: value }, [])).toThrow();
  }
  expect(() => programInput({ stdin: { field: "missing" } }, {}, [])).toThrow("string");
  expect(() => programInput({ argv: ["toString"] }, {}, [])).toThrow("string");
});
