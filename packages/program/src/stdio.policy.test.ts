import { expect, test } from "bun:test";
import { CompilerError, compile } from "./_compiler.ts";
import { cap } from "./bindings.ts";
import type { StdioMapping } from "./capability-data.types.ts";

const deadline = 5000;
const mapping: StdioMapping = {
  stdin: { field: "body" },
  argv: ["pattern"],
  env: Object.fromEntries([["LC_ALL", "locale"]]),
};
const operation = {
  input: { body: "string", pattern: "string", locale: "string", count: "number" },
  outcomes: { found: {}, missed: {} },
  stdio: mapping,
} as const;

test("a native action's field mapping survives pinning and cannot move to another driver", () => {
  const filter = cap.program("filter", { cmd: ["grep", "--"], actions: { find: operation } });
  const { endpoint } = filter.declaration;
  if (!endpoint) {
    throw new Error("Missing executable");
  }
  expect(compile("pin", endpoint, deadline).stdio).toEqual({ find: mapping });
  expect(() => compile("pin", { ...endpoint, stdio: { other: mapping } }, deadline)).toThrow(
    "Unknown mapped action",
  );
  const env = Object.fromEntries([["SEATD_ROOT", "body"]]);
  expect(() => compile("pin", { ...endpoint, stdio: { find: { env } } }, deadline)).toThrow("denied");
  expect(() => cap.program("lines", { cmd: ["peer"], io: "jsonl", actions: { find: operation } })).toThrow(
    "native stdio",
  );
});

test("a mapping names only declared string fields and rejects unknown directives", () => {
  for (const stdio of [
    { argv: ["count"] },
    { env: Object.fromEntries([["NAME", "unknown"]]) },
    { stdin: { field: "unknown" } },
    { stdin: "none", interpolate: true },
    { argv: "pattern" },
    { stdin: { field: "body", suffix: "!" } },
  ]) {
    const imported: StdioMapping = JSON.parse(JSON.stringify(stdio));
    expect(() => compile("stdio", { find: { ...operation, stdio: imported } }, true)).toThrow(CompilerError);
  }
});

test("imported mappings must match the independent action input schema", () => {
  const filter = cap.program("filter", { cmd: ["grep", "--"], actions: { find: operation } });
  const { endpoint } = filter.declaration;
  if (!endpoint) {
    throw new Error("Missing executable");
  }
  const objective = {
    action: "find",
    timeoutMs: deadline,
    endpoint,
    contract: {
      scope: "filter",
      proof: "found",
      limit: 1,
      effects: { find: { input: { body: "string" }, outcomes: operation.outcomes } },
    },
  } as const;
  expect(() => compile("endpoint", objective, ["find"])).toThrow("declared string input");
});
