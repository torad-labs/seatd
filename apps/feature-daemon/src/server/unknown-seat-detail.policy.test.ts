import { expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { enrichUnknownSeatFailure, targetInUnknownSeatReason } from "./unknown-seat-detail.policy.ts";

const EXITED_AT_MS = 1_795_125_845_000;
const ELAPSED_MS = 138_000;
const NOW_MS: number = EXITED_AT_MS + ELAPSED_MS;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad test seat name: ${raw}`);
  }
  return parsed.value;
}

test("leaves UNKNOWN_SEAT untouched when the seat never ran and no live seat shares its prefix", () => {
  const failure = { code: "UNKNOWN_SEAT" as const, reason: "unknown seat: nope" };
  expect(
    enrichUnknownSeatFailure({
      failure,
      rawTarget: "nope",
      nowMs: NOW_MS,
      exited: undefined,
      liveNames: ["seatd-lead", "splice-lead"],
      isLiveSeat: false,
      isLivePipeSeat: false,
    }),
  ).toEqual(failure);
});

test("reports exit timestamp and live campaign siblings sharing the prefix", () => {
  const enriched = enrichUnknownSeatFailure({
    failure: {
      code: "UNKNOWN_SEAT",
      reason: "no screen for seat: card-rows-close-worker-5",
    },
    rawTarget: "card-rows-close-worker-5",
    nowMs: NOW_MS,
    exited: {
      seat: seatNamed("card-rows-close-worker-5"),
      endedAt: EXITED_AT_MS,
      endReason: "natural",
      exit: { code: 0, signal: undefined },
      isSeatId: false,
    },
    liveNames: ["card-rows-close-worker-7", "card-rows-close-coordinator", "unrelated-seat"],
    isLiveSeat: false,
    isLivePipeSeat: false,
  });
  expect(enriched.reason).toBe(
    "no screen for seat: card-rows-close-worker-5 (exited 2m 18s ago at 2026-11-19T22:04:05.000Z, exit 0; live with prefix 'card-rows-close-': card-rows-close-coordinator, card-rows-close-worker-7)",
  );
});

test("names the former seat for stale seat_<n> ids without stuttering when the reason already names it", () => {
  const enriched = enrichUnknownSeatFailure({
    failure: { code: "UNKNOWN_SEAT", reason: "unknown seat: seat_12" },
    rawTarget: "seat_12",
    nowMs: NOW_MS,
    exited: {
      seat: seatNamed("worker-2"),
      endedAt: EXITED_AT_MS,
      endReason: "killed",
      exit: { code: 137, signal: "SIGKILL" },
      isSeatId: true,
    },
    liveNames: ["worker-3"],
    isLiveSeat: false,
    isLivePipeSeat: false,
  });
  expect(enriched.reason).toBe(
    "unknown seat: seat_12 (was worker-2, exited 2m 18s ago at 2026-11-19T22:04:05.000Z, killed; live with prefix 'worker-': worker-3)",
  );

  const tombstone = enrichUnknownSeatFailure({
    failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: worker-2" },
    rawTarget: "seat_12",
    nowMs: NOW_MS,
    exited: {
      seat: seatNamed("worker-2"),
      endedAt: EXITED_AT_MS,
      endReason: "natural",
      exit: { code: 0, signal: undefined },
      isSeatId: true,
    },
    liveNames: [],
    isLiveSeat: false,
    isLivePipeSeat: false,
  });
  expect(tombstone.reason).toBe(
    "no screen for seat: worker-2 (exited 2m 18s ago at 2026-11-19T22:04:05.000Z, exit 0)",
  );
});

test("explains live pipe-seat screen refusals and leaves live-seat token/viewport refusals untouched", () => {
  const enriched = enrichUnknownSeatFailure({
    failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: desk" },
    rawTarget: "desk",
    nowMs: NOW_MS,
    exited: undefined,
    liveNames: ["desk", "desk-2"],
    isLiveSeat: true,
    isLivePipeSeat: true,
  });
  expect(enriched.reason).toBe(
    "no screen for seat: desk (pipe seat is live and has no terminal screen; use status)",
  );

  const tokenFailure = {
    code: "UNKNOWN_SEAT" as const,
    reason: "no process of pipe seat desk runs under that token",
  };
  expect(
    enrichUnknownSeatFailure({
      failure: tokenFailure,
      rawTarget: "desk",
      nowMs: NOW_MS,
      exited: undefined,
      liveNames: ["desk", "desk-2"],
      isLiveSeat: true,
      isLivePipeSeat: true,
    }),
  ).toEqual(tokenFailure);
  expect(targetInUnknownSeatReason("unknown seat: card-rows-close-worker-5")).toBe(
    "card-rows-close-worker-5",
  );
});

test("says how the seat ended in fields beside the sentence, only those the daemon recorded", () => {
  const context = {
    failure: { code: "UNKNOWN_SEAT" as const, reason: "unknown seat: probe" },
    rawTarget: "probe",
    nowMs: NOW_MS,
    liveNames: [],
    isLiveSeat: false,
    isLivePipeSeat: false,
  };
  const exitedWith = (facts: {
    readonly endReason: "natural" | "killed" | "signaled";
    readonly exit: { readonly code: number | undefined; readonly signal: string | undefined } | undefined;
  }): ReturnType<typeof enrichUnknownSeatFailure> =>
    enrichUnknownSeatFailure({
      ...context,
      exited: { seat: seatNamed("probe"), endedAt: EXITED_AT_MS, isSeatId: false, ...facts },
    });
  expect(exitedWith({ endReason: "natural", exit: { code: 2, signal: undefined } }).ended).toEqual({
    exitCode: 2,
    signal: undefined,
    end: "natural",
    endedAt: EXITED_AT_MS,
  });
  expect(
    exitedWith({ endReason: "signaled", exit: { code: undefined, signal: "SIGTERM" } }).ended,
  ).toMatchObject({
    signal: "SIGTERM",
    end: "signaled",
  });
  const killed = exitedWith({ endReason: "killed", exit: undefined });
  expect(killed.reason).toContain("killed");
  expect(killed.ended).toMatchObject({ end: "killed", endedAt: EXITED_AT_MS });
  expect(killed.ended?.exitCode).toBeUndefined();
});
