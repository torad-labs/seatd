import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { ATTEMPT_LEASES_CAPABILITY } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_UNKNOWN_LAUNCH } from "@seatd/protocol/managed-pipes";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { binding, plan, run } from "../composition/_inspection.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { retireClusterCapabilities } from "./cluster-lifecycle.service.ts";
import type { LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import { ServicePool } from "./service-pool.service.ts";
import { endpointSpecFor } from "./workspace-target.service.ts";

const SHORT_CLEANUP_MS = 80;
const RUN_TIMEOUT_MS = 60_000;
const SEAT_LENGTH = 16;
const QUICK_ENVIRONMENT = "00000000-0000-4000-8000-00000000000a";
const SLOW_ENVIRONMENT = "00000000-0000-4000-8000-00000000000b";

function tool(id: string, cwd: string): ReturnType<typeof cap.program>["declaration"] {
  return cap.program(id, {
    cmd: [id],
    cwd,
    io: "jsonl",
    workspace: "isolated",
    cleanupMs: SHORT_CLEANUP_MS,
    actions: { work: { input: {}, outcomes: { [`${id}Worked`]: {} } } },
  }).declaration;
}

function lease(environmentId: string): LeaseFenceRecord {
  return { environmentId, leaseId: crypto.randomUUID(), generation: "seat_1", fence: 1 };
}

function text(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return "";
}

/** The daemon's answer to every lease change: done. What was asked is kept per environment. */
function leaseLedger(asked: Map<string, string[]>): (args: JsonObject) => JsonObject {
  return (args: JsonObject): JsonObject => {
    const environmentId = text(args.environmentId);
    asked.set(environmentId, [...(asked.get(environmentId) ?? []), text(args.action)]);
    return {
      ok: true,
      result: {
        producerEpoch: "00000000-0000-4000-8000-0000000000ff",
        idempotentReplay: false,
        lease: { environmentId, fence: 1, state: "available" },
      },
    };
  };
}

/** The slow tool's launch key, and its launch as the daemon reports it while the tool has not stopped. */
function stillRetiring(row: Lifetime, cwd: string): { readonly key: string; readonly reply: JsonObject } {
  const slow = row.plan.caps?.find(({ id }) => id === "slow");
  if (slow === undefined || slow.kind === "service" || slow.kind === "daemon-stream") {
    throw new Error("Missing the slow tool");
  }
  const { key, endpoint, sessionRun } = endpointSpecFor(row, slow);
  const result = {
    launchKey: key,
    scoped: true,
    declaration: endpoint.template.id,
    status: "retiring",
    cwd,
    directory: cwd,
    session: `${sessionRun ?? row.run}:${endpoint.template.id}`,
    seat: key.slice(0, SEAT_LENGTH),
    episode: "seat_1",
  };
  return { key, reply: { ok: true, result } };
}

/** Retires a run of two leased tools, `slow` first, and gives the lease changes asked for `quick`. */
async function retireBeside(
  retireSlow: (launch: JsonObject) => JsonObject,
): Promise<{ readonly isRefused: boolean; readonly quick: readonly string[] }> {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const row: Lifetime = {
    run,
    key: "key",
    subject: "sample",
    started: Date.now(),
    plan: {
      ...plan,
      objective: { ...plan.objective, timeoutMs: RUN_TIMEOUT_MS },
      caps: [tool("quick", dir.path), tool("slow", dir.path)],
    },
    leaseBindings: { quick: lease(QUICK_ENVIRONMENT), slow: lease(SLOW_ENVIRONMENT) },
  };
  const slow = stillRetiring(row, dir.path);
  const asked = new Map<string, string[]>();
  using _daemon = standIn(dir.path, [...Object.values(MANAGED_CAPABILITY), ATTEMPT_LEASES_CAPABILITY], {
    undefined: leaseLedger(asked),
    inspect: ({ launchKey }: JsonObject) => {
      if (launchKey === slow.key) {
        return slow.reply;
      }
      return { ok: false, error: "BACKEND_DENIED", reason: MANAGED_UNKNOWN_LAUNCH };
    },
    retire: () => retireSlow(slow.reply),
  });
  const { signal } = new AbortController();
  const context = {
    root: dir.path,
    rows,
    broker: rows.broker,
    servicePool: new ServicePool(rows),
    signal,
    exited: new Set<string>(),
  };
  const [outcome] = await Promise.allSettled([retireClusterCapabilities(context, row, { isClean: true })]);
  return {
    isRefused: outcome.status === "rejected",
    quick: asked.get(QUICK_ENVIRONMENT) ?? [],
  };
}

test("a tool that only runs out of time leaves the lease of the tool retired after it clean", async () => {
  const { isRefused, quick } = await retireBeside((launch) => launch);
  expect(isRefused).toBe(true);
  expect(quick).toContain("reset");
  expect(quick).not.toContain("revoke");
});

test("a tool the daemon refuses to retire still quarantines the lease of the tool retired after it", async () => {
  const { isRefused, quick } = await retireBeside(() => ({
    ok: false,
    error: "BACKEND_DENIED",
    reason: "archived task conflict",
  }));
  expect(isRefused).toBe(true);
  expect(quick).toContain("revoke");
  expect(quick).not.toContain("reset");
});

/**
 * The daemon after a tool ended by itself before its lease was released: it ended the lease as
 * interrupted, refuses the release, resets when asked, and says the tool's run ended with `reason`.
 */
function interruptedLease(
  held: LeaseFenceRecord,
  { reason, asked }: { readonly reason: string; readonly asked: string[] },
): (args: JsonObject) => JsonObject {
  const ended = { ...held, state: "quarantined", endReason: "interrupted", expiresAtMs: 1 };
  const row = { ...ended, episodeId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const producerEpoch = "00000000-0000-4000-8000-0000000000ff";
  return (args: JsonObject): JsonObject => {
    const action = text(args.action);
    if (action === "" && typeof args.seat === "string") {
      const end = { reason, at: 1, exitCode: 0, signal: null };
      return { ok: true, result: { seat: args.seat, state: "exited", episode: "seat_1", end } };
    }
    asked.push(action);
    if (action === "inspect") {
      return { ok: true, result: { producerEpoch, environments: [row], hasMore: false } };
    }
    if (action === "reset") {
      const freed = { environmentId: held.environmentId, fence: held.fence, state: "available" };
      return { ok: true, result: { producerEpoch, idempotentReplay: false, lease: freed } };
    }
    return { ok: false, error: "BACKEND_DENIED", reason: "attempt lease refused" };
  };
}

/** Retires a run of one leased tool that ended by itself, as the daemon recorded with `reason`. */
async function retireEnded(
  reason: string,
): Promise<{ readonly failure: string; readonly asked: readonly string[] }> {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const held = lease(QUICK_ENVIRONMENT);
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "quick-seat" };
  const row: Lifetime = {
    run,
    key: "key",
    subject: "sample",
    started: Date.now(),
    plan: { ...plan, caps: [tool("quick", dir.path)] },
    leaseBindings: { quick: held },
    capLives: { quick: { ...live, kind: "pipe-tool" } },
  };
  const asked: string[] = [];
  const advertised = [...Object.values(MANAGED_CAPABILITY), ATTEMPT_LEASES_CAPABILITY, SEAT_DONE_CAPABILITY];
  using _daemon = standIn(dir.path, advertised, { undefined: interruptedLease(held, { reason, asked }) });
  const { signal } = new AbortController();
  const context = {
    root: dir.path,
    rows,
    broker: rows.broker,
    servicePool: new ServicePool(rows),
    signal,
    exited: new Set<string>(),
  };
  const [outcome] = await Promise.allSettled([retireClusterCapabilities(context, row, { isClean: true })]);
  let failure = "";
  if (outcome.status === "rejected") {
    failure = String(outcome.reason);
  }
  return { failure, asked };
}

test("a piped tool that ended by itself before its release leaves its lease clean once the daemon saw it end", async () => {
  const { failure, asked } = await retireEnded("natural");
  expect(failure).toBe("");
  expect(asked).toContain("reset");
  expect(asked).not.toContain("revoke");
});

test("a piped tool the daemon lost sight of keeps its lease quarantined", async () => {
  const { failure, asked } = await retireEnded("faultTruncated");
  expect(failure).toContain("Lease for quick remains quarantined");
  expect(asked).toContain("revoke");
  expect(asked).not.toContain("reset");
});
