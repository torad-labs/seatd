import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { type ClientPrincipal, formatPrincipal, type Principal, type RoleName } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type AttachLedger, createAttachLedger } from "./attach-ledger.service.ts";
import type { MintedToken, MintRefusal, MintRequest } from "./attach-token.types.ts";
import { authorize, authorizeExtension } from "./authorization.policy.ts";
import type { AuthorizationDecision, AuthorizationRequest } from "./authorization.types.ts";
import type { ClientTokenRepository, ClientTokenWriteFailure } from "./client-token.repository.ts";
import type { TokenRepository } from "./token.repository.ts";

/** A seat's, the host's, a role's or an attach token: 32 random bytes, 64 hex characters. */
const TOKEN_BYTES = 32;

/** An attach token's mint id: 8 random bytes, 16 hex characters. */
const MINT_ID_BYTES = 8;

interface AccessContext {
  readonly deps: AccessServiceDeps;
  readonly ledger: AttachLedger;
}

function present(
  context: AccessContext,
  token: string,
  now: number,
): Result<Principal, AuthenticationFailure> {
  if (token.length === 0) {
    return err({ kind: "tokenEmpty" });
  }
  const principal = context.deps.tokens.resolve(token);
  if (principal === undefined) {
    return err({ kind: "tokenUnknown" });
  }
  if (principal.kind !== "attach") {
    // A host, role or seat grant is not spent by being presented (`Auth.kt:285`).
    return ok(principal);
  }
  return context.ledger.present({ token, principal }, now);
}

function authenticate(context: AccessContext, token: string): Result<Principal, AuthenticationFailure> {
  const now = context.deps.clock.monotonicMs();
  const outcome = present(context, token, now);
  // Every connection attempt ages out expired leases, so capacity frees up for other seats
  // between mints, not only before the next one (`Auth.kt:279-282`).
  context.ledger.sweepExpired(now);
  return outcome;
}

function identify(context: AccessContext, token: string): SeatName | undefined {
  if (token.length === 0) {
    return undefined;
  }
  const principal = context.deps.tokens.resolve(token);
  if (principal?.kind === "seat") {
    return principal.seat;
  }
  return undefined;
}

function mintSeatToken(context: AccessContext, seat: SeatName): string {
  const token = context.deps.ids.token(TOKEN_BYTES);
  issueSeatToken(context, { seat, token });
  return token;
}

/** Issuing retires whatever token this seat name held before, so a respawn cannot be answered with the dead seat's token (`Auth.kt:145-151`). */
function issueSeatToken(
  context: AccessContext,
  grant: { readonly seat: SeatName; readonly token: string },
): void {
  context.deps.tokens.issue(grant.token, {
    principal: { kind: "seat", seat: grant.seat },
    expiresAt: undefined,
  });
}

/** Whether no grant holds the token, or the seat's own does. */
function isSeatTokenFree(
  context: AccessContext,
  grant: { readonly seat: SeatName; readonly token: string },
): boolean {
  const principal = context.deps.tokens.resolve(grant.token);
  return principal === undefined || (principal.kind === "seat" && principal.seat === grant.seat);
}

/** Each principal once, in the order it first appears. */
function distinctPrincipals(principals: readonly Principal[]): Principal[] {
  const seen = new Set<string>();
  const distinct: Principal[] = [];
  for (const principal of principals) {
    const name = formatPrincipal(principal);
    if (!seen.has(name)) {
      seen.add(name);
      distinct.push(principal);
    }
  }
  return distinct;
}

function revokeSeat(context: AccessContext, seat: SeatName): readonly Principal[] {
  // The attach tokens first, then the seat's own grants.
  const attachSessions = context.ledger.closeSessionsOf(seat);
  const revoked = context.deps.tokens.revokeSeat(seat);
  return distinctPrincipals([...attachSessions, ...revoked]);
}

function mintAttachToken(
  context: AccessContext,
  command: AttachMintCommand,
): Result<MintedToken, MintRefusal> {
  const { deps, ledger } = context;
  const { requester, seat } = command;
  const now = deps.clock.monotonicMs();
  ledger.sweepExpired(now);
  const request: MintRequest = {
    requester,
    seat,
    isSeatLive: command.isSeatLive,
    isQuiesced: command.isQuiesced,
    breach: ledger.breachOf({ requester, seat, now }),
    // The machine takes the token and the mint id as given, so a refused mint spends two draws of
    // randomness. It writes no journal line, which is the flood surface the caps guard (`Auth.kt:174-177`).
    token: deps.ids.token(TOKEN_BYTES),
    mintId: deps.ids.token(MINT_ID_BYTES),
    wallMs: deps.clock.now(),
    monotonicMs: now,
    lifetimeMs: deps.limits.lifetimeMs,
  };
  return ledger.mint(request);
}

function publishClientTokens(context: AccessContext): Result<void, ClientTokenWriteFailure> {
  const { clientTokens, ids, roles, tokens } = context.deps;
  const clients: readonly ClientPrincipal[] = [
    { kind: "host" },
    ...roles.map((role): ClientPrincipal => ({ kind: "role", role })),
  ];
  for (const client of clients) {
    const token = ids.token(TOKEN_BYTES);
    const written = clientTokens.write(client, token);
    if (!written.ok) {
      return written;
    }
    // Issuing retires the token this client held before, so a role is one live token, as the host is.
    tokens.issue(token, { principal: client, expiresAt: undefined });
  }
  return ok();
}

function releaseSession(context: AccessContext, principal: Principal): void {
  if (principal.kind !== "attach") {
    // Only a consumed attach token leaves a binding behind (`Auth.kt:318-323`).
    return;
  }
  context.ledger.releaseSession(principal);
}

/**
 * The attach token's lifetime and the four caps on minting it (09-wire-protocol.md,
 * `server/auth/Auth.kt:25-47`). The values arrive through `Deps`, from `daemon-config.ts`.
 */
export interface AttachTokenLimits {
  /** How long a minted token may wait for its first connection. */
  readonly lifetimeMs: number;
  readonly outstandingPerSeat: number;
  readonly outstandingGlobal: number;
  /** The width of the sliding window both issuance caps are counted over. */
  readonly issuanceWindowMs: number;
  readonly issuanceGlobalPerWindow: number;
  readonly issuancePerRequesterSeatPerWindow: number;
}

/** The legacy's numbers (`Auth.kt:25-47`), which `daemon-config.ts` starts from. */
export const DEFAULT_ATTACH_TOKEN_LIMITS: AttachTokenLimits = {
  lifetimeMs: 60_000,
  outstandingPerSeat: 2,
  outstandingGlobal: 64,
  issuanceWindowMs: 60_000,
  issuanceGlobalPerWindow: 300,
  issuancePerRequesterSeatPerWindow: 30,
};

/** What the `attach_token_mint` verb knows and the service does not. */
export interface AttachMintCommand {
  /** The authenticated principal that asked, which the per-requester issuance cap is keyed on. */
  readonly requester: Principal;
  readonly seat: SeatName;
  /** Whether that seat has a live screen, the legacy's `requireScreen` (`Dispatch.kt:1334`). */
  readonly isSeatLive: boolean;
  readonly isQuiesced: boolean;
}

/**
 * Why a presented token did not authenticate. The server answers all of them `PRINCIPAL_DENIED` with
 * the legacy's one text, "invalid or missing token" (`server/SocketServer.kt:1516-1521`); the kind is
 * for the log.
 */
export type AuthenticationFailure =
  | { readonly kind: "tokenEmpty" }
  | { readonly kind: "tokenUnknown" }
  | { readonly kind: "attachTokenExpired" };

export interface AccessServiceDeps {
  readonly tokens: TokenRepository;
  readonly clientTokens: ClientTokenRepository;
  /**
   * The configured client roles, in configured order (`SEATD_ROLES`, 17-evaluation-layer.md
   * section 2). Each is issued a standing token at each start, as the host is.
   */
  readonly roles: readonly RoleName[];
  readonly journal: JournalRepository;
  readonly ids: IdSource;
  /**
   * A lease's deadline and the issuance windows are counted on `monotonicMs`, so a wall-clock step
   * cannot expire a lease early, extend one, or reopen a cap. `now` stamps only the mint reply.
   */
  readonly clock: Clock;
  readonly limits: AttachTokenLimits;
  readonly logger: Logger;
}

export interface AccessService {
  /**
   * Who the token in a connection's first frame is (`SocketServer.kt:1506-1531`). A host, role or seat
   * token resolves as often as it is presented. An attach token resolves once and dies in the act,
   * whether the connection it opened succeeds or not.
   */
  authenticate(token: string): Result<Principal, AuthenticationFailure>;
  /** Whether a principal may call a verb on a target, by the pure policy. */
  authorize(request: AuthorizationRequest): AuthorizationDecision;
  /** Whether a principal may call a running extension's verb, by the class the extension declares. */
  authorizeExtension(request: AuthorizationRequest): AuthorizationDecision;
  /**
   * The live seat a token names, for `identify` (17-evaluation-layer.md section 3), or undefined
   * for every other token: unknown, empty, the host's, a role's, an attach token, or a seat token
   * revoked at its process's exit. It reads the token map and changes nothing, so an attach grant
   * is never spent by it.
   */
  identify(token: string): SeatName | undefined;
  /** The seat's 64-hex token, minted at spawn and carried in its environment (`Dispatch.kt:654`). */
  mintSeatToken(seat: SeatName): string;
  /**
   * The seat's token again, as a previous run of this daemon minted it, for a seat whose process the
   * terminal holder kept running across the restart (20-terminal-holder.md section 6.2).
   */
  restoreSeatToken(seat: SeatName, token: string): void;
  /**
   * Whether a seat may take `token` again: no grant holds it, or this seat's own does. A token the host, a role,
   * another seat or an attach holds is never given to a seat, whose revoke would then lock its holder out.
   */
  isSeatTokenFree(seat: SeatName, token: string): boolean;
  /**
   * Kills the seat's token (`Dispatch.kt:579`) and, a port choice that 05-ports.md records, every
   * attach token for it. Returns the principals whose live connections the server must now destroy
   * (06-state-machines.md section 7).
   */
  revokeSeat(seat: SeatName): readonly Principal[];
  /** Mints a single-use attach token for the host, a role or a seat, or says why it refused. */
  mintAttachToken(command: AttachMintCommand): Result<MintedToken, MintRefusal>;
  /**
   * Mints a fresh token for the host and then for each configured role, in order, and writes each
   * to its client's file at 0600 before issuing it, so the previous run's tokens resolve to nothing.
   * A client whose write fails is not issued, so no live grant exists for a token no client can
   * read, and the clients after it are not written. The legacy issues first and writes second
   * (`server/auth/HostToken.kt:122-126`), which leaves such a grant behind.
   */
  publishClientTokens(): Result<void, ClientTokenWriteFailure>;
  /**
   * An authenticated connection closed, so the attach session it held goes with it
   * (`SocketServer.kt:1026`). A no-op for every other kind of principal.
   */
  releaseSession(principal: Principal): void;
}

/**
 * Access decides who may call what: the host's token and each role's, one token per seat, and
 * single-use attach tokens minted for one seat and one connection. The attach-token machine owns every rule about a minted
 * token's life; this service keeps the counters the machine is told about, runs its effects through
 * the ports, and answers the verb (06-state-machines.md section 7).
 */
export function createAccessService(deps: AccessServiceDeps): AccessService {
  const { tokens, journal, logger, limits } = deps;
  const context: AccessContext = {
    deps,
    ledger: createAttachLedger({ tokens, journal, logger, limits }),
  };

  return {
    authenticate: (token: string): Result<Principal, AuthenticationFailure> => authenticate(context, token),
    // The policy is the whole answer. The service exposes it so delivery never reaches into the domain.
    authorize,
    authorizeExtension,
    identify: (token: string): SeatName | undefined => identify(context, token),
    mintSeatToken: (seat: SeatName): string => mintSeatToken(context, seat),
    restoreSeatToken: (seat: SeatName, token: string): void => {
      if (isSeatTokenFree(context, { seat, token })) {
        issueSeatToken(context, { seat, token });
      }
    },
    isSeatTokenFree: (seat: SeatName, token: string): boolean => isSeatTokenFree(context, { seat, token }),
    revokeSeat: (seat: SeatName): readonly Principal[] => revokeSeat(context, seat),
    mintAttachToken: (command: AttachMintCommand): Result<MintedToken, MintRefusal> =>
      mintAttachToken(context, command),
    publishClientTokens: (): Result<void, ClientTokenWriteFailure> => publishClientTokens(context),
    releaseSession: (principal: Principal): void => releaseSession(context, principal),
  };
}
