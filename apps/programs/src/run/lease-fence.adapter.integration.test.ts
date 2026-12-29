import { expect, test } from "bun:test";
import { ATTEMPT_LEASES_CAPABILITY } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { acquireExclusiveLease, releaseExclusiveLease } from "./lease-fence.adapter.ts";

const LEASE_TTL_MS = 10_000;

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

/**
 * A daemon that refuses every release, as it does for a lease that is no longer held, and shows `row`.
 * Asked about a seat's run, it answers `seat`.
 */
function refusingRelease(
  row: JsonObject,
  { actionsSeen, seat }: { readonly actionsSeen: string[]; readonly seat?: JsonObject },
): (args: JsonObject) => JsonObject {
  return (args: JsonObject): JsonObject => {
    const action = textField(args.action);
    if (action === "" && typeof args.seat === "string") {
      return { ok: true, result: { seat: args.seat, ...seat } };
    }
    actionsSeen.push(action);
    if (action === "inspect") {
      return {
        ok: true,
        result: { producerEpoch: crypto.randomUUID(), environments: [row], hasMore: false },
      };
    }
    return { ok: false, error: "BACKEND_DENIED", reason: "attempt lease refused" };
  };
}

test("a refused release counts as reset only when the daemon shows this lease was reset", async () => {
  const environmentId = crypto.randomUUID();
  const lease = { environmentId, leaseId: crypto.randomUUID(), generation: "seat_1", fence: 2 } as const;
  const ended = {
    ...lease,
    state: "quarantined",
    episodeId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
  };
  const laterFence = lease.fence + 1;
  const cases = [
    { row: { environmentId, fence: lease.fence, state: "available" }, status: "reset" },
    { row: { ...ended, fence: laterFence, endReason: "interrupted", expiresAtMs: 1 }, status: "reset" },
    { row: { ...ended, endReason: "revoked", expiresAtMs: 1 }, status: "quarantined" },
    { row: { ...ended, endReason: "interrupted", expiresAtMs: 1 }, status: "quarantined" },
    { row: { environmentId, fence: lease.fence - 1, state: "available" }, status: "quarantined" },
  ] as const;
  const answers = await Promise.all(
    cases.map(async ({ row }) => {
      using dir = replayDirectory();
      const actionsSeen: string[] = [];
      using _daemon = standIn(dir.path, [ATTEMPT_LEASES_CAPABILITY], {
        undefined: refusingRelease(row, { actionsSeen }),
      });
      const status = await releaseExclusiveLease(dir.path, lease, { shouldReset: false, isClean: true });
      return { status, isRevoked: actionsSeen.includes("revoke") };
    }),
  );
  expect(answers).toEqual(cases.map(({ status }) => ({ status, isRevoked: status === "quarantined" })));
});

test("an interrupted lease is given back without its release only when the daemon saw its owner's run end", async () => {
  const environmentId = crypto.randomUUID();
  const lease = { environmentId, leaseId: crypto.randomUUID(), generation: "seat_1", fence: 2 } as const;
  const row = {
    ...lease,
    state: "quarantined",
    endReason: "interrupted",
    episodeId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    expiresAtMs: 1,
  };
  const owner = { tool: "tool", seat: "worker", episode: "seat_1" };
  const ended = (reason: string, episode = "seat_1"): JsonObject => ({
    state: "exited",
    episode,
    end: { reason, at: 1, exitCode: 0, signal: null },
  });
  const cases = [
    { seat: ended("natural"), owner, status: "released" },
    { seat: ended("killed"), owner, status: "released" },
    // The daemon lost sight of the run in a crash: its processes may have outlived it.
    { seat: ended("faultTruncated"), owner, status: "quarantined" },
    { seat: { state: "running", episode: "seat_1" }, owner, status: "quarantined" },
    // A later run of the same seat says nothing of the one that owned the lease.
    { seat: ended("natural", "seat_2"), owner, status: "quarantined" },
    { seat: ended("natural"), owner: undefined, status: "quarantined" },
  ] as const;
  const answers = await Promise.all(
    cases.map(async ({ seat, owner: asked }) => {
      using dir = replayDirectory();
      const actionsSeen: string[] = [];
      using _daemon = standIn(dir.path, [ATTEMPT_LEASES_CAPABILITY, SEAT_DONE_CAPABILITY], {
        undefined: refusingRelease(row, { actionsSeen, seat }),
      });
      const status = await releaseExclusiveLease(dir.path, lease, {
        shouldReset: false,
        isClean: true,
        ...(asked && { owner: asked }),
      });
      return { status, isRevoked: actionsSeen.includes("revoke") };
    }),
  );
  expect(answers).toEqual(cases.map(({ status }) => ({ status, isRevoked: status === "quarantined" })));
});
