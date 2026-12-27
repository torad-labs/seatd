import { expect, test } from "bun:test";
import { compileReactions } from "@seatd/program/reactions";
import { checkChildGrants } from "./attachment-realm.policy.ts";

test("the enclosing objective and port independently bound a nested program's grant", () => {
  const realmPolicy = { grants: [{ target: "catalog", mode: "observe" }] } as const;
  const objective = { action: "inspect", timeoutMs: 1000, realmPolicy };
  const plan = compileReactions("reader", [
    { id: "start", when: "program.started", intent: "inspect" },
    { id: "accept", when: "check.passed", intent: "success" },
    { id: "reject", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ], { objective });
  const port = { id: "review", realmPolicy };
  const other = { grants: [{ target: "different", mode: "exclusive" }] } as const;
  expect(() => checkChildGrants(objective, port, plan)).not.toThrow();
  expect(() => checkChildGrants({ ...objective, realmPolicy: other }, port, plan)).toThrow("howToGrant");
  expect(() => checkChildGrants(objective, { id: port.id }, plan)).toThrow("realmDenied");
  expect(() => checkChildGrants(objective, { ...port, realmPolicy: other }, plan)).toThrow("catalog");
});
