import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { MintLimit, MintLimitBreach } from "./attach-token.types.ts";

interface IssuanceWindows {
  /**
   * Accepted mint times, in monotonic ms, inside the issuance window, in total and per requester and
   * seat (`Auth.kt:112-118`).
   */
  readonly mintTimes: number[];
  readonly mintTimesByRequesterSeat: Map<string, number[]>;
}

interface CapsContext {
  readonly deps: MintCapsDeps;
  readonly windows: IssuanceWindows;
}

function limitBreach(limit: MintLimit, reason: string): MintLimitBreach {
  return { limit, reason };
}

/** Keeps the times at or after `cutoff`, in place, so the arrays the maps hold stay the same ones. */
function pruneBefore(times: number[], cutoff: number): void {
  let kept = 0;
  for (const at of times) {
    if (at >= cutoff) {
      times[kept] = at;
      kept += 1;
    }
  }
  times.length = kept;
}

function issuanceKeyOf(requester: Principal, seat: SeatName): string {
  return `${formatPrincipal(requester)}|${seat}`;
}

/** The two standing counts, the legacy's first checks (`Auth.kt:193-238`). */
function outstandingBreachOf(context: CapsContext, seat: SeatName): MintLimitBreach | undefined {
  const { limits, leases } = context.deps;
  if (leases.countOutstanding(undefined) >= limits.outstandingGlobal) {
    return limitBreach(
      "outstandingGlobal",
      `MINT_LEASE_EXHAUSTED: ${limits.outstandingGlobal} outstanding attach leases (global cap)`,
    );
  }
  const outstandingForSeat = leases.countOutstanding(seat);
  if (outstandingForSeat >= limits.outstandingPerSeat) {
    return limitBreach(
      "outstandingPerSeat",
      `MINT_LEASE_EXHAUSTED: ${outstandingForSeat} outstanding attach leases ` +
        `for seat '${seat}' (per-seat cap)`,
    );
  }
  return undefined;
}

/** The two issuance-rate counts, after the standing ones (`Auth.kt:193-238`). */
function rateBreachOf(context: CapsContext, request: IssuanceRequest): MintLimitBreach | undefined {
  const { limits } = context.deps;
  const { requester, seat, now } = request;
  const { mintTimes, mintTimesByRequesterSeat } = context.windows;
  const cutoff = now - limits.issuanceWindowMs;
  pruneBefore(mintTimes, cutoff);
  if (mintTimes.length >= limits.issuanceGlobalPerWindow) {
    return limitBreach(
      "issuanceGlobal",
      `MINT_LEASE_EXHAUSTED: issuance-rate exceeded — ${limits.issuanceGlobalPerWindow} mints ` +
        `in the last ${limits.issuanceWindowMs}ms (global rate)`,
    );
  }
  const key = issuanceKeyOf(requester, seat);
  const times = mintTimesByRequesterSeat.get(key);
  if (times === undefined) {
    return undefined;
  }
  pruneBefore(times, cutoff);
  if (times.length < limits.issuancePerRequesterSeatPerWindow) {
    return undefined;
  }
  return limitBreach(
    "issuancePerRequesterSeat",
    "MINT_LEASE_EXHAUSTED: issuance-rate exceeded — " +
      `${limits.issuancePerRequesterSeatPerWindow} mints in the last ${limits.issuanceWindowMs}ms ` +
      `for '${key}' (per requester+seat rate)`,
  );
}

/** An accepted mint counts against both windows from here on (`Auth.kt:236-237`). */
function recordMint(context: CapsContext, request: IssuanceRequest): void {
  const { requester, seat, now } = request;
  const { mintTimes, mintTimesByRequesterSeat } = context.windows;
  mintTimes.push(now);
  const key = issuanceKeyOf(requester, seat);
  const times = mintTimesByRequesterSeat.get(key);
  if (times === undefined) {
    mintTimesByRequesterSeat.set(key, [now]);
    return;
  }
  times.push(now);
}

/** Drops the mint times outside the window, and the per-requester windows that are left empty. */
function sweepWindows(context: CapsContext, now: number): void {
  const { mintTimes, mintTimesByRequesterSeat } = context.windows;
  const cutoff = now - context.deps.limits.issuanceWindowMs;
  pruneBefore(mintTimes, cutoff);
  for (const [key, times] of mintTimesByRequesterSeat) {
    pruneBefore(times, cutoff);
    if (times.length === 0) {
      mintTimesByRequesterSeat.delete(key);
    }
  }
}

/** The caps on minting an attach token (`server/auth/Auth.kt:25-47`). */
export type MintCapLimits = Readonly<
  Record<
    | "outstandingPerSeat"
    | "outstandingGlobal"
    | "issuanceWindowMs"
    | "issuanceGlobalPerWindow"
    | "issuancePerRequesterSeatPerWindow",
    number
  >
>;

/** Who asked for a mint, and for which seat, at what monotonic time. */
export interface IssuanceRequest {
  readonly requester: Principal;
  readonly seat: SeatName;
  readonly now: number;
}

/** The leases standing now, which the standing caps count. */
export interface OutstandingLeases {
  /** How many leases stand outstanding for one seat, or across every seat when `seat` is undefined. */
  countOutstanding(seat: SeatName | undefined): number;
}

export interface MintCapsDeps {
  readonly limits: MintCapLimits;
  readonly leases: OutstandingLeases;
}

/** The standing caps and the issuance-rate windows a mint is judged against. */
export interface MintCaps {
  /**
   * Which cap, if any, this mint would break, with the legacy's reason text verbatim: the wire has
   * five error codes, so the `MINT_LEASE_EXHAUSTED` distinction rides the reason. The order is the
   * legacy's: the standing counts first, then the issuance rate.
   */
  breachOf(request: IssuanceRequest): MintLimitBreach | undefined;
  /** An accepted mint counts against both windows from here on. */
  recordMint(request: IssuanceRequest): void;
  /** Drops the windows' expired times, so a mint frees capacity before it counts it. */
  sweep(now: number): void;
}

export function createMintCaps(deps: MintCapsDeps): MintCaps {
  const context: CapsContext = {
    deps,
    windows: { mintTimes: [], mintTimesByRequesterSeat: new Map() },
  };

  return {
    breachOf(request: IssuanceRequest): MintLimitBreach | undefined {
      return outstandingBreachOf(context, request.seat) ?? rateBreachOf(context, request);
    },
    recordMint(request: IssuanceRequest): void {
      recordMint(context, request);
    },
    sweep(now: number): void {
      sweepWindows(context, now);
    },
  };
}
