import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { transitionAttachToken } from "./attach-token.machine.ts";
import type {
  AttachTokenEffect,
  AttachTokenState,
  AttachTokenTransition,
  MintedToken,
  MintLimitBreach,
  MintRefusal,
  MintRequest,
} from "./attach-token.types.ts";
import {
  createMintCaps,
  type IssuanceRequest,
  type MintCapLimits,
  type MintCaps,
  type OutstandingLeases,
} from "./mint-caps.service.ts";
import type { TokenRepository } from "./token.repository.ts";

/** An attach token the ledger still tracks. `none` is the state before a mint and is never stored. */
type TrackedAttachState = Exclude<AttachTokenState, { readonly kind: "none" }>;

interface LedgerContext {
  readonly deps: AttachLedgerDeps;
  /**
   * One machine state per attach token the ledger still tracks, keyed by the token. Its outstanding
   * entries are the outstanding-lease count, and its presented entries are the live attach sessions a
   * seat's exit must close (`Auth.kt:92-110`).
   */
  readonly attachStates: Map<string, TrackedAttachState>;
  readonly caps: MintCaps;
}

function applyEffect(context: LedgerContext, effect: AttachTokenEffect): void {
  const { tokens, journal, logger } = context.deps;
  switch (effect.kind) {
    case "issueToken":
      tokens.issue(effect.token, { principal: effect.principal, expiresAt: effect.expiresAt });
      return;
    case "recordMinted":
      journal.append({
        kind: "attach_token_minted",
        seat: effect.seat,
        episode: undefined,
        body: { principal: formatPrincipal(effect.principal) },
      });
      return;
    case "purgeToken":
      // The grant dies here. A session the token already opened lives on in `attachStates`, which
      // is how a seat's exit can still close it (`Auth.kt:103-110,263-268`).
      tokens.consume(effect.token);
      return;
    case "rejected":
      logger.warn("attach token event rejected", { event: effect.event, state: effect.state });
      return;
    case "replyMinted":
    case "refuseMint":
    case "acceptConnection":
    case "refuseConnection":
    case "closeConnection":
    case "releaseSession":
      // Outcomes: the caller reads them off the effect list, and the state below decides whether
      // this token stays tracked.
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unknown attach token effect ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * Runs the effects in order, then stores the new state, and hands the list to the caller. An effect
 * that throws leaves the state as it was, so a mint whose journal write fails holds no lease.
 */
function runAttachTransition(
  context: LedgerContext,
  token: string,
  transition: AttachTokenTransition,
): readonly AttachTokenEffect[] {
  for (const effect of transition.effects) {
    applyEffect(context, effect);
  }
  const { state } = transition;
  if (state.kind === "outstanding" || state.kind === "presented") {
    context.attachStates.set(token, state);
  } else {
    // `none` means the mint was refused and no token exists; `expired` is terminal and purged, and
    // dropping it is what a later presentation of that token finding nothing already means.
    context.attachStates.delete(token);
  }
  return transition.effects;
}

/**
 * Ages out every lease whose lifetime has passed, and drops the empty issuance windows, so a mint
 * and a connection attempt both free capacity before they count it (`Auth.kt:170-173,247-259`).
 */
function sweepExpired(context: LedgerContext, now: number): void {
  for (const [token, state] of context.attachStates) {
    runAttachTransition(context, token, transitionAttachToken(state, { kind: "tick", now }));
  }
  context.caps.sweep(now);
}

/** How many leases stand outstanding for one seat, or across every seat when `seat` is undefined. */
function countOutstanding(
  attachStates: ReadonlyMap<string, TrackedAttachState>,
  seat: SeatName | undefined,
): number {
  const outstanding = [...attachStates.values()].filter(
    (state) => state.kind === "outstanding" && (seat === undefined || state.minted.seat === seat),
  );
  return outstanding.length;
}

function presentAttach(
  context: LedgerContext,
  grant: AttachGrant,
  now: number,
): Result<Principal, AttachPresentationFailure> {
  const { token, principal } = grant;
  const state = context.attachStates.get(token);
  if (state === undefined) {
    // An attach grant the machine has no state for cannot be judged live, so it is refused and
    // dropped rather than trusted. Refusing beats throwing: the frame boundary answers a thrown
    // bug with SPAWN_FAILED, which would say nothing true about an authentication (docs/agent-integration.md).
    context.deps.logger.error("attach grant with no machine state", {
      seat: principal.seat,
      mintId: principal.mintId,
    });
    context.deps.tokens.consume(token);
    return err({ kind: "tokenUnknown" });
  }
  const transition = transitionAttachToken(state, { kind: "presented", at: now });
  for (const effect of runAttachTransition(context, token, transition)) {
    if (effect.kind === "acceptConnection") {
      return ok(effect.principal);
    }
    if (effect.kind === "refuseConnection") {
      return err({ kind: "attachTokenExpired" });
    }
  }
  throw new Error("the attach-token machine answered a presentation with neither accept nor refuse");
}

function mintAttach(context: LedgerContext, request: MintRequest): Result<MintedToken, MintRefusal> {
  const { requester, seat, monotonicMs } = request;
  const transition = transitionAttachToken({ kind: "none" }, { kind: "mintRequested", request });
  for (const effect of runAttachTransition(context, request.token, transition)) {
    if (effect.kind === "replyMinted") {
      context.caps.recordMint({ requester, seat, now: monotonicMs });
      return ok(effect.minted);
    }
    if (effect.kind === "refuseMint") {
      return err(effect.refusal);
    }
  }
  throw new Error("the attach-token machine answered a mint with neither a reply nor a refusal");
}

/**
 * A seat's attach tokens die with the seat: an outstanding one is purged, a live session is closed.
 * The legacy's revoke of the seat principal reaches neither (`Dispatch.kt:579`, `Auth.kt:306-314`);
 * 05-ports.md makes revoke close them, and the machine's `seatExited` rows are where that happens.
 */
function closeSessionsOf(context: LedgerContext, seat: SeatName): readonly Principal[] {
  const closing: Principal[] = [];
  for (const [token, state] of context.attachStates) {
    if (state.minted.seat === seat) {
      const transition = transitionAttachToken(state, { kind: "seatExited" });
      for (const effect of runAttachTransition(context, token, transition)) {
        if (effect.kind === "closeConnection") {
          closing.push(effect.principal);
        }
      }
    }
  }
  return closing;
}

function releaseSession(context: LedgerContext, principal: AttachPrincipal): void {
  // A scan over the tracked tokens: there are at most a few dozen outstanding leases plus one
  // entry per live attach session, and a connection closes far less often than a chunk arrives.
  for (const [token, state] of context.attachStates) {
    const { minted } = state;
    if (minted.seat === principal.seat && minted.mintId === principal.mintId) {
      runAttachTransition(context, token, transitionAttachToken(state, { kind: "connectionClosed" }));
      return;
    }
  }
}

/** An attach principal: what a token names once it is an attach token. */
export type AttachPrincipal = Extract<Principal, { readonly kind: "attach" }>;

/** An attach token as presented: the token itself, and the principal it names. */
export interface AttachGrant {
  readonly token: string;
  readonly principal: AttachPrincipal;
}

/** Why an attach token did not authenticate. */
export type AttachPresentationFailure =
  | { readonly kind: "tokenUnknown" }
  | { readonly kind: "attachTokenExpired" };

export interface AttachLedgerDeps {
  readonly tokens: TokenRepository;
  readonly journal: JournalRepository;
  readonly logger: Logger;
  readonly limits: MintCapLimits;
}

/**
 * The attach tokens the service still tracks, and the counters the mint caps are judged on. The
 * attach-token machine owns every rule about a minted token's life; the ledger keeps the state and the
 * counters the machine is told about, and runs its effects through the ports.
 */
export interface AttachLedger {
  /** Ages out expired leases and empty issuance windows. */
  sweepExpired(now: number): void;
  /** Which cap, if any, this mint would break, with the legacy's reason text (`MintCaps.breachOf`). */
  breachOf(request: IssuanceRequest): MintLimitBreach | undefined;
  /** Runs a mint request through the machine, and counts it against both windows when it is accepted. */
  mint(request: MintRequest): Result<MintedToken, MintRefusal>;
  /** Spends the presentation of an attach token. */
  present(grant: AttachGrant, now: number): Result<Principal, AttachPresentationFailure>;
  /** Purges the seat's outstanding attach tokens, and returns the principals of the sessions it closed. */
  closeSessionsOf(seat: SeatName): readonly Principal[];
  /** An attach session's connection closed, so the session goes with it. */
  releaseSession(principal: AttachPrincipal): void;
}

export function createAttachLedger(deps: AttachLedgerDeps): AttachLedger {
  const attachStates = new Map<string, TrackedAttachState>();
  const leases: OutstandingLeases = {
    countOutstanding: (seat: SeatName | undefined): number => countOutstanding(attachStates, seat),
  };
  const caps = createMintCaps({ limits: deps.limits, leases });
  const context: LedgerContext = { deps, attachStates, caps };

  return {
    sweepExpired: (now: number): void => sweepExpired(context, now),
    breachOf: (request: IssuanceRequest): MintLimitBreach | undefined => caps.breachOf(request),
    mint: (request: MintRequest): Result<MintedToken, MintRefusal> => mintAttach(context, request),
    present: (grant: AttachGrant, now: number): Result<Principal, AttachPresentationFailure> =>
      presentAttach(context, grant, now),
    closeSessionsOf: (seat: SeatName): readonly Principal[] => closeSessionsOf(context, seat),
    releaseSession: (principal: AttachPrincipal): void => releaseSession(context, principal),
  };
}
