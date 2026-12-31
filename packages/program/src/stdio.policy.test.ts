import { expect, test } from "bun:test";
import { CompilerError, compile } from "./_compiler.ts";
import { cap } from "./bindings.ts";
import type { StdioMapping } from "./capability-data.types.ts";

const deadline = 5000;
const actionTimeoutMs = 1500;
const maxTagCount = 4;
const mapping: StdioMapping = {
  stdin: { field: "body" },
  argv: ["pattern", "count", "isCaseInsensitive"],
  env: Object.fromEntries([
    ["LC_ALL", "locale"],
    ["MAX_MATCHES", "count"],
    ["IGNORE_CASE", "isCaseInsensitive"],
  ]),
  envPassthrough: ["CUDA_VISIBLE_DEVICES"],
  parseLastJsonLine: true,
};
const operation = {
  input: {
    body: "string",
    pattern: "string",
    locale: "string",
    count: "number",
    isCaseInsensitive: "boolean",
    tags: { kind: "array", element: "string", maxLength: maxTagCount },
  },
  outcomes: { found: {}, missed: {} },
  timeoutMs: actionTimeoutMs,
  stdio: mapping,
} as const;

test("a native action's field mapping and timeout survive pinning and cannot move to another driver", () => {
  const filter = cap.program("filter", { cmd: ["grep", "--"], actions: { find: operation } });
  const { endpoint } = filter.declaration;
  if (!endpoint) {
    throw new Error("Missing executable");
  }
  const pinned = compile("pin", endpoint, deadline);
  expect(pinned.stdio).toEqual({ find: mapping });
  expect(pinned.timeouts).toEqual({ find: actionTimeoutMs });
  expect(() => compile("pin", { ...endpoint, stdio: { other: mapping } }, deadline)).toThrow(
    "Unknown mapped action",
  );
  expect(() => compile("pin", { ...endpoint, timeouts: { find: 0 } }, deadline)).toThrow("timeoutMs");
  expect(() => compile("pin", { ...endpoint, timeouts: { other: actionTimeoutMs } }, deadline)).toThrow(
    "timeoutMs",
  );
  const env = Object.fromEntries([["SEATD_ROOT", "body"]]);
  expect(() => compile("pin", { ...endpoint, stdio: { find: { env } } }, deadline)).toThrow("denied");
  expect(() =>
    compile("pin", { ...endpoint, stdio: { find: { envPassthrough: ["LD_PRELOAD"] } } }, deadline),
  ).toThrow("denied");
  expect(() =>
    compile("pin", { ...endpoint, stdio: { find: { envPassthrough: Object.keys(env) } } }, deadline),
  ).toThrow("denied");
  expect(() => cap.program("lines", { cmd: ["peer"], io: "jsonl", actions: { find: operation } })).toThrow(
    "native stdio",
  );
});

test("argv and env accept scalar fields while raw stdin requires string and unknown directives fail", () => {
  const passthroughOnly = cap.program("gpu", {
    cmd: ["python3"],
    actions: {
      train: {
        input: {},
        outcomes: { done: {}, failed: {} },
        stdio: { envPassthrough: ["CUDA_VISIBLE_DEVICES"], parseLastJsonLine: true },
      },
    },
  });
  expect(passthroughOnly.declaration.endpoint?.stdio).toEqual({
    train: { envPassthrough: ["CUDA_VISIBLE_DEVICES"], parseLastJsonLine: true },
  });
  for (const stdio of [
    { argv: ["tags"] },
    { env: Object.fromEntries([["TAGS", "tags"]]) },
    { stdin: { field: "count" } },
    { env: Object.fromEntries([["NAME", "unknown"]]) },
    { stdin: { field: "unknown" } },
    { envPassthrough: ["BAD-NAME"] },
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
  expect(() => compile("endpoint", objective, ["find"])).toThrow("declared scalar input");
});
