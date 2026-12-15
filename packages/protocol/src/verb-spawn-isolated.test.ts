import { expect, test } from "bun:test";
import { ISOLATED_SEATS_CAPABILITY } from "./capabilities.ts";
import { parseSpawnIsolated } from "./verb-spawn-isolated.ts";
import { VERB_CAPABILITIES, VERB_TABLE } from "./verbs.ts";

const TOO_LONG = 32_769;
const launch = { seat: "test", mode: "ephemeral" as const, argv: ["run", "a b", "$a;", "--", "🥝", ""] };
test("isolation has its own capability and never changes native spawn", () => {
  expect(VERB_TABLE.spawnIsolated.capability).toBe(ISOLATED_SEATS_CAPABILITY);
  expect(VERB_CAPABILITIES).toContain(ISOLATED_SEATS_CAPABILITY);
  expect(VERB_TABLE.spawn.capability).toBeUndefined();
  expect(parseSpawnIsolated(launch)).toEqual({ ok: true, value: { ...launch, env: {} } });
  expect(VERB_TABLE.isolationReconcile.parseArguments({ seat: "x" }).ok).toBe(false);
});
test("unexpected inputs never select a default backend", () => {
  for (const change of [
    { mode: "native" },
    { workDir: "/" },
    { mode: "openshell" },
    { profile: "a" },
    { mode: "openshell", profile: "a", env: {} },
    { argv: [] },
    { argv: ["a\0"] },
    { argv: ["a".repeat(TOO_LONG)], mode: "openshell", profile: "a" },
    { env: Object.fromEntries([["PATH", "."]]) },
    { env: { value: 42 } },
    { env: [] },
    { cols: 0 },
    { provider: "p" },
    { policy: "x" },
    { gateway: "x" },
    { mount: "x" },
    { seat: ".." },
  ]) {
    expect(parseSpawnIsolated({ ...launch, ...change }).ok).toBe(false);
  }
});
