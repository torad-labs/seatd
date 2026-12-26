import { expect, test } from "bun:test";
import { ATTEMPT_LEASES_CAPABILITY } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { PROCESS_EVENTS_CAPABILITY } from "@seatd/protocol/process-events";
import { cap } from "@seatd/workflow/capabilities";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { acquireExclusiveLease, releaseExclusiveLease } from "./lease-fence.adapter.ts";
import { observeDaemonStream } from "./stream-observer.adapter.ts";

const LEASE_TTL_MS = 10_000;
const STREAM_LIMIT_MS = 5000;
const MOCK_PID = 42;
const MOCK_AT = 100;

function textField(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return "";
}

function leaseHandler(options: {
  readonly producerEpoch: string;
  readonly leaseId: string;
  readonly actionsSeen: string[];
  shouldFailReset(): boolean;
}): (args: JsonObject) => JsonObject {
  const { producerEpoch, leaseId, actionsSeen, shouldFailReset } = options;
  return (args: JsonObject): JsonObject => {
    const action = textField(args.action);
    actionsSeen.push(action);
    if (action === "reset" && shouldFailReset()) {
      return { ok: false, error: "BACKEND_DENIED", reason: "dirty reset failed" };
    }
    const environmentId = textField(args.environmentId);
    if (action === "reserve") {
      return {
        ok: true,
        result: {
          producerEpoch,
          idempotentReplay: false,
          lease: {
            environmentId,
            leaseId,
            generation: "seat_1",
            fence: 1,
            state: "leased",
            episodeId: textField(args.episodeId),
            runId: textField(args.runId),
            expiresAtMs: Date.now() + LEASE_TTL_MS,
            endReason: null,
          },
        },
      };
    }
    return {
      ok: true,
      result: {
        producerEpoch,
        idempotentReplay: false,
        lease: { environmentId, fence: 2, state: "available" },
      },
    };
  };
}

test("exclusive attempt-leases reserve, reset on clean release, and quarantine on failed reset", async () => {
  using dir = replayDirectory();
  const producerEpoch = crypto.randomUUID();
  const leaseId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const episodeId = crypto.randomUUID();
  const environmentId = crypto.randomUUID();
  let resetShouldFail = false;
  const actionsSeen: string[] = [];

  using _daemon = standIn(dir.path, [ATTEMPT_LEASES_CAPABILITY], {
    undefined: leaseHandler({
      producerEpoch,
      leaseId,
      actionsSeen,
      shouldFailReset: () => resetShouldFail,
    }),
  });

  const lease = await acquireExclusiveLease(dir.path, {
    seat: "seat-a",
    runId,
    episodeId,
    environmentId,
    ttlMs: LEASE_TTL_MS,
  });
  expect(lease).toEqual({
    environmentId,
    leaseId,
    generation: "seat_1",
    fence: 1,
  });

  if (lease === undefined) {
    throw new Error("Expected acquired lease");
  }
  expect(await releaseExclusiveLease(dir.path, lease, { shouldReset: true, isClean: true })).toBe("reset");

  resetShouldFail = true;
  expect(await releaseExclusiveLease(dir.path, lease, { shouldReset: true, isClean: true })).toBe(
    "quarantined",
  );
  expect(await releaseExclusiveLease(dir.path, lease, { shouldReset: true, isClean: false })).toBe(
    "quarantined",
  );
  expect(actionsSeen).toContain("revoke");
});

test("observeDaemonStream persists SQLite cursors and emits an explicit gap fact when watch resets", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  let watchId = "watch-1";
  let nextCursor = 2;

  using _daemon = standIn(dir.path, [PROCESS_EVENTS_CAPABILITY], {
    undefined: () => ({
      ok: true,
      result: {
        watch: watchId,
        there: 1,
        next: nextCursor,
        coverage: "complete",
        events: [{ kind: "started", pid: MOCK_PID, at: MOCK_AT, parent: 1, command: "bun", workDir: "/tmp" }],
      },
    }),
  });

  const streamCap = cap.stream("procs", { source: "process-events", events: ["started", "exited"] });
  const limit = { deadline: Date.now() + STREAM_LIMIT_MS, signal: new AbortController().signal };

  const first = await observeDaemonStream(dir.path, { run: "r1", capability: streamCap, store: rows, limit });
  expect(first.some((entry) => entry.kind === "event" && entry.eventKind === "started")).toBe(true);
  expect(rows.readStreamCursor("r1", "procs")).toMatchObject({ watch: "watch-1", cursor: 2 });

  watchId = "watch-2";
  nextCursor = 1;
  const second = await observeDaemonStream(dir.path, {
    run: "r1",
    capability: streamCap,
    store: rows,
    limit,
  });
  expect(second.some((entry) => entry.kind === "gap")).toBe(true);
  expect(rows.readStreamCursor("r1", "procs")).toMatchObject({ watch: "watch-2", cursor: 1 });
});
