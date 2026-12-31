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
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";
import type { LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import { ServicePool } from "./service-pool.service.ts";
import { endpointSpecFor } from "./workspace-target.service.ts";

const SHORT_CLEANUP_MS = 80;
const RUN_TIMEOUT_MS = 60_000;
const SEAT_LENGTH = 16;
const QUICK_ENVIRONMENT = "00000000-0000-4000-8000-00000000000a";
const SLOW_ENVIRONMENT = "00000000-0000-4000-8000-00000000000b";

function tool(id: string, cwd: string, cleanupMs?: number): ReturnType<typeof cap.program>["declaration"] {
  return cap.program(id, {
    cmd: [id],
    cwd,
    io: "jsonl",
    workspace: "isolated",
    ...(cleanupMs !== undefined && { cleanupMs }),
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

function leaseLedger({ environmentId }: JsonObject): JsonObject {
  return {
    ok: true,
    result: {
      producerEpoch: "00000000-0000-4000-8000-0000000000ff",
      idempotentReplay: false,
      lease: { environmentId: text(environmentId), fence: 1, state: "available" },
    },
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

async function retire(root: string, rows: Endpoints, row: Lifetime): Promise<PromiseSettledResult<void>> {
  const context = {
    root,
    rows,
    broker: rows.broker,
    servicePool: new ServicePool(rows),
    signal: new AbortController().signal,
    exited: new Set<string>(),
  };
  const [outcome] = await Promise.allSettled([retireClusterCapabilities(context, row, { isClean: true })]);
  return outcome;
}

/** Retires a run of two leased tools, `slow` first, and gives the lease changes asked for `quick`. */
async function retireBeside(
  retireSlow: (launch: JsonObject) => JsonObject,
  slowCleanupMs?: number,
): Promise<{ readonly failure: unknown; readonly quick: readonly string[] }> {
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
      caps: [tool("quick", dir.path), tool("slow", dir.path, slowCleanupMs)],
    },
    leaseBindings: { quick: lease(QUICK_ENVIRONMENT), slow: lease(SLOW_ENVIRONMENT) },
  };
  const slow = stillRetiring(row, dir.path);
  using daemon = standIn(dir.path, [...Object.values(MANAGED_CAPABILITY), ATTEMPT_LEASES_CAPABILITY], {
    undefined: leaseLedger,
    inspect: ({ launchKey }: JsonObject) => {
      if (launchKey === slow.key) {
        return slow.reply;
      }
      return { ok: false, error: "BACKEND_DENIED", reason: MANAGED_UNKNOWN_LAUNCH };
    },
    retire: () => retireSlow(slow.reply),
  });
  const outcome = await retire(dir.path, rows, row);
  if (outcome.status === "fulfilled") {
    throw new Error("Expected the slow tool to fail retirement");
  }
  return {
    failure: outcome.reason,
    quick: daemon.asked
      .filter((args) => args.environmentId === QUICK_ENVIRONMENT)
      .map((args) => text(args.action)),
  };
}

test("a tool that only runs out of time leaves the lease of the tool retired after it clean", async () => {
  const { failure, quick } = await retireBeside((launch) => launch, SHORT_CLEANUP_MS);
  expect(failure).toBeInstanceOf(EndpointDeadlineError);
  expect(quick).toContain("reset");
  expect(quick).not.toContain("revoke");
});

test("a tool the daemon refuses to retire still quarantines the lease of the tool retired after it", async () => {
  const { failure, quick } = await retireBeside(() => ({
    ok: false,
    error: "BACKEND_DENIED",
    reason: "archived task conflict",
  }));
  expect(failure).toMatchObject({ message: "archived task conflict" });
  expect(quick).toContain("revoke");
  expect(quick).not.toContain("reset");
});

/** The tool exited before release, so the daemon quarantined its lease as interrupted. */
function interruptedLease(held: LeaseFenceRecord, reason: string): (args: JsonObject) => JsonObject {
  const ended = { ...held, state: "quarantined", endReason: "interrupted", expiresAtMs: 1 };
  const row = { ...ended, episodeId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const producerEpoch = "00000000-0000-4000-8000-0000000000ff";
  return (args: JsonObject): JsonObject => {
    const action = text(args.action);
    if (action === "" && typeof args.seat === "string") {
      const end = { reason, at: 1, exitCode: 0, signal: null };
      return { ok: true, result: { seat: args.seat, state: "exited", episode: "seat_1", end } };
    }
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
  const advertised = [...Object.values(MANAGED_CAPABILITY), ATTEMPT_LEASES_CAPABILITY, SEAT_DONE_CAPABILITY];
  using daemon = standIn(dir.path, advertised, { undefined: interruptedLease(held, reason) });
  const outcome = await retire(dir.path, rows, row);
  let failure = "";
  if (outcome.status === "rejected") {
    failure = String(outcome.reason);
  }
  return { failure, asked: daemon.asked.map((args) => text(args.action)) };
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
