import { expect, test } from "bun:test";
import { endLease, transitionLease } from "./attempt-lease.machine.ts";
import type { Active, Binding } from "./attempt-lease.types.ts";

const binding: Binding = {
  environmentId: "00000000-0000-4000-8000-000000000001",
  leaseId: "00000000-0000-4000-8000-000000000002",
  generation: "seat_1",
  fence: 1,
};
const admission = {
  ...binding,
  runId: "00000000-0000-4000-8000-000000000003",
  episodeId: "00000000-0000-4000-8000-000000000004",
  expiresAtMs: 10,
} as const;
const active: Active = { ...admission, state: "leased", endReason: null };
const available = { state: "available", fence: 1, environmentId: binding.environmentId } as const;
const reserve = { action: "reserve", admission } as const;
const renew = { ...binding, action: "renew", expiresAtMs: 12, previous: undefined, canRenew: true } as const;
const reset = { ...binding, action: "reset" } as const;
const now = { now: 9 } as const;

test("admission consumes one fence only; neither quarantine nor exhaustion recycles it", () => {
  expect(transitionLease(undefined, reserve, now)?.row).toEqual(active);
  expect(transitionLease(active, reserve, now)).toEqual({ row: active, isReplay: true });
  expect(transitionLease(available, reserve, now)?.row.fence).toBe(2);
  expect(transitionLease({ ...available, fence: Number.MAX_SAFE_INTEGER }, reserve, now)).toBeUndefined();
  expect(
    transitionLease(active, { action: "reserve", admission: { ...admission, runId: binding.leaseId } }, now),
  ).toBeUndefined();
  expect(transitionLease(endLease(active, "interrupted"), reserve, now)).toBeUndefined();
  expect(transitionLease(active, reset, now)).toBeUndefined();
  expect(transitionLease(undefined, reset, now)).toBeUndefined();
});

test("renew before expiry, replay the prior expiry, never renew at expiry or beyond the cap", () => {
  expect(transitionLease(active, renew, now)?.row).toEqual({ ...active, expiresAtMs: renew.expiresAtMs });
  expect(transitionLease(active, { ...renew, previous: active.expiresAtMs }, now)).toEqual({
    row: active,
    isReplay: true,
  });
  expect(transitionLease(active, { ...renew, canRenew: false }, now)).toBeUndefined();
  expect(transitionLease(active, renew, { now: active.expiresAtMs })).toBeUndefined();
  expect(transitionLease(endLease(active, "expired"), renew, now)).toBeUndefined();
});

test("release and revoke replay only their own matching end; reset alone clears quarantine", () => {
  for (const [action, reason] of [
    ["release", "released"],
    ["revoke", "revoked"],
  ] as const) {
    const request = { action, ...binding };
    const row = endLease(active, reason);
    expect(transitionLease(active, request, now)).toEqual({ row, isReplay: false });
    expect(transitionLease(row, request, now)).toEqual({ row, isReplay: true });
    expect(transitionLease(endLease(active, "expired"), request, now)).toBeUndefined();
  }
  for (const reason of ["released", "expired", "interrupted", "revoked", "replaced", "restart"] as const) {
    const row = endLease(active, reason);
    expect(transitionLease(row, reset, now)?.row).toEqual(available);
    for (const stale of [
      { fence: 2 },
      { generation: "seat_2" },
      { leaseId: admission.runId },
      { environmentId: admission.runId },
    ] as const) {
      expect(transitionLease(row, { ...reset, ...stale }, now)).toBeUndefined();
      expect(transitionLease(active, { ...renew, ...stale }, now)).toBeUndefined();
      expect(transitionLease(active, { action: "release", ...binding, ...stale }, now)).toBeUndefined();
    }
  }
  expect(transitionLease(available, reset, now)).toBeUndefined();
  expect(transitionLease(available, reset, { ...now, receipt: binding })?.isReplay).toBe(true);
  expect(transitionLease({ ...available, fence: 2 }, reset, { ...now, receipt: binding })).toBeUndefined();
});
