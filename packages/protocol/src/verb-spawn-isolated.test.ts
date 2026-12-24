import { expect, test } from "bun:test";
import { parseSpawnIsolated } from "./verb-spawn-isolated.ts";
import { VERB_TABLE } from "./verbs.ts";

const TOO_LONG = 32_769;
const launch = { seat: "test", mode: "ephemeral" as const, argv: ["run", "a b", "$a;", "--", "🥝", ""] };
test("an isolated spawn admits only a complete isolation configuration", () => {
  expect(parseSpawnIsolated(launch)).toEqual({ ok: true, value: { ...launch, env: {} } });
  expect(VERB_TABLE.isolationReconcile.parseArguments({ seat: "x" }).ok).toBe(false);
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
