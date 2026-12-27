import { expect, test } from "bun:test";
import { cap } from "./bindings.ts";
import { endpointFor, pin } from "./endpoint.policy.ts";
import { type StdioMapping, stdioFor } from "./stdio.policy.ts";

const deadline = 5000;
const mapping: StdioMapping = { stdin: { field: "body" }, argv: ["pattern"], env: { LC_ALL: "locale" } };
const operation = {
  input: { body: "string", pattern: "string", locale: "string", count: "number" },
  outcomes: { Found: {}, Missed: {} },
  stdio: mapping,
} as const;

test("a native action's field mapping survives pinning and cannot move to another driver", () => {
  const filter = cap.program("filter", { cmd: ["grep", "--"], actions: { find: operation } });
  const endpoint = filter.declaration.endpoint;
  if (!endpoint) {
    throw new Error("Missing executable");
  }
  expect(pin(endpoint, deadline).stdio).toEqual({ find: mapping });
  expect(() => pin({ ...endpoint, stdio: { other: mapping } }, deadline)).toThrow("Unknown mapped action");
  expect(() => pin({ ...endpoint, stdio: { find: { env: { SEATD_ROOT: "body" } } } }, deadline)).toThrow("denied");
  expect(() => cap.program("lines", { cmd: ["peer"], io: "jsonl", actions: { find: operation } })).toThrow("native stdio");
});

test("a mapping names only declared string fields and rejects unknown directives", () => {
  for (const stdio of [
    { argv: ["count"] }, { env: { NAME: "unknown" } }, { stdin: { field: "unknown" } },
    { stdin: "none", interpolate: true }, { argv: "pattern" }, { stdin: { field: "body", suffix: "!" } },
  ]) {
    expect(() => stdioFor({ find: { ...operation, stdio: stdio as StdioMapping } }, true)).toThrow();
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
      proof: "Found",
      limit: 1,
      effects: { find: { input: { body: "string" }, outcomes: operation.outcomes } },
    },
  } as const;
  expect(() => endpointFor(objective, new Set(["find"]))).toThrow("declared string input");
});
