import { expect, test } from "bun:test";
import { verifyPlan } from "./verify.policy.ts";

const TEMPLATE = {
  adapter: "acp",
  argv: ["agent"],
  cwd: ".",
  workspace: "isolated",
  interfaces: ["conversation@1"],
  actions: ["input"],
};

test("a check names the programs whose failures a resolver would only know by their exit code", () => {
  const node = {
    kind: "activity",
    effect: "read",
    attempts: 1,
    deadlineMs: 1000,
    artifact: { code: "0", sha256: Bun.CryptoHasher.hash("sha256", "0", "hex") },
    outcomes: ["accepted"],
    result: {},
    reads: [],
    requires: [],
  };
  const plan = {
    version: 1,
    name: "told",
    start: "quiet",
    sessions: { one: TEMPLATE },
    cases: [],
    nodes: {
      quiet: { ...node, edges: [{ outcome: "accepted", target: "loud" }] },
      loud: { ...node, diagnostic: "stderr", edges: [{ outcome: "accepted", target: "done" }] },
      done: { kind: "end", result: {}, reads: [], requires: [], edges: [] },
    },
  };
  const toldOf = (value: unknown): string[] => {
    const verdict = verifyPlan(value);
    if (!verdict.ok) {
      throw new Error(JSON.stringify(verdict.diagnostics));
    }
    return verdict.assumptions.filter((line) => line.includes("exit code"));
  };
  expect(toldOf(plan)).toEqual([]);
  expect(toldOf({ ...plan, resolver: { pool: ["one"], attempts: 1, deadlineMs: 1000 } })).toEqual([
    "The resolver is told only the exit code when one of these fails, as they set no diagnostic: quiet.",
  ]);
});
