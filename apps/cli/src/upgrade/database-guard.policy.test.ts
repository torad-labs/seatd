import { expect, test } from "bun:test";
import { databaseRefusal } from "./database-guard.policy.ts";

test("databaseRefusal refuses upgrade when unfenced workflows.sqlite has active legacy runs", () => {
  const refused = databaseRefusal({
    version: "0.4.0",
    schema: 10,
    inPlace: 10,
    database: { kind: "at", schema: 10 },
    path: "/tmp/seatd.db",
    activeWorkflows: { path: "/tmp/workflows.sqlite", runs: ["legacy-run-1"] },
  });
  expect(refused?.code).toBe("DATABASE_UNKNOWN");
  expect(refused?.reason).toContain("legacy-run-1");
  expect(refused?.hint).toContain("drain-copy");
});

test("databaseRefusal refuses upgrade when workflows.sqlite cannot be read", () => {
  const refused = databaseRefusal({
    version: "0.4.0",
    schema: 10,
    inPlace: 10,
    database: { kind: "at", schema: 10 },
    path: "/tmp/seatd.db",
    activeWorkflows: { path: "/tmp/workflows.sqlite", runs: [], unreadableReason: "permission denied" },
  });
  expect(refused?.code).toBe("DATABASE_UNKNOWN");
  expect(refused?.reason).toContain("permission denied");
});
