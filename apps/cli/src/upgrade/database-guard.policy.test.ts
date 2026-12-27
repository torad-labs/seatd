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
  expect(refused?.hint).toContain("seatd workflow drain-copy SOURCE_ROOT --program-root PRIVATE_EMPTY_ROOT");
  expect(refused?.hint).toContain("--abandon-legacy-workflows");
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
  expect(refused?.hint).toContain("--abandon-legacy-workflows");
});

test("databaseRefusal allows bypassing activeWorkflows with abandonLegacyWorkflows", () => {
  expect(
    databaseRefusal({
      version: "0.4.0",
      schema: 10,
      inPlace: 10,
      database: { kind: "at", schema: 10 },
      path: "/tmp/seatd.db",
      activeWorkflows: { path: "/tmp/workflows.sqlite", runs: ["legacy-run-1"] },
      shouldAbandonLegacyWorkflows: true,
    }),
  ).toBeUndefined();
  expect(
    databaseRefusal({
      version: "0.4.0",
      schema: 10,
      inPlace: 10,
      database: { kind: "at", schema: 10 },
      path: "/tmp/seatd.db",
      activeWorkflows: { path: "/tmp/workflows.sqlite", runs: [], unreadableReason: "permission denied" },
      shouldAbandonLegacyWorkflows: true,
    }),
  ).toBeUndefined();
});

test("databaseRefusal still refuses DATABASE_NEWER even when abandonLegacyWorkflows is set", () => {
  const refused = databaseRefusal({
    version: "0.3.0",
    schema: 9,
    inPlace: 10,
    database: { kind: "at", schema: 10 },
    path: "/tmp/seatd.db",
    activeWorkflows: { path: "/tmp/workflows.sqlite", runs: ["legacy-run-1"] },
    shouldAbandonLegacyWorkflows: true,
  });
  expect(refused?.code).toBe("DATABASE_NEWER");
  expect(refused?.reason).toContain("schema 10");
});
