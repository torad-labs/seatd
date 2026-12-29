import { expect, test } from "bun:test";
import { ATTEMPT_LEASES_CAPABILITY } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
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
