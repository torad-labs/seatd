import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type {
  AttachTokenEffect,
  AttachTokenInput,
  AttachTokenState,
  MintedToken,
  MintLimitBreach,
  MintRequest,
} from "./attach-token.types.ts";

/** A token is 64 hex characters, from 32 random bytes. */
const TOKEN_LENGTH = 64;

/** The legacy's lifetime for an attach token (`Auth.kt:25`). */
const LIFETIME_MS = 60_000;

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

/** A configured role's principal, by the name `SEATD_ROLES` would give it. */
export function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

export const seat = seatName("builder-a");
export const token = "c".repeat(TOKEN_LENGTH);
export const mintId = "0000000000000001";
// The wall clock and the monotonic clock read different numbers, as they do on a real machine: the
// reply's expiry is counted on the first and the lease's deadline on the second.
export const wallMintedAt = 1_760_000_000_000;
export const mintedAt = 1_000_000;
export const expiresAt: number = wallMintedAt + LIFETIME_MS;
export const deadlineMs: number = mintedAt + LIFETIME_MS;
export const attachPrincipal: Principal = { kind: "attach", seat, mintId };

export const request = (fields: Partial<MintRequest> = {}): MintRequest => ({
  requester: { kind: "host" },
  seat,
  isSeatLive: true,
  isQuiesced: false,
  breach: undefined,
  token,
  mintId,
  wallMs: wallMintedAt,
  monotonicMs: mintedAt,
  lifetimeMs: LIFETIME_MS,
  ...fields,
});
export const mintBy = (fields: Partial<MintRequest> = {}): AttachTokenInput => ({
  kind: "mintRequested",
  request: request(fields),
});

export const minted: MintedToken = { token, principal: attachPrincipal, seat, mintId, expiresAt };
export const none: AttachTokenState = { kind: "none" };
export const outstanding: AttachTokenState = { kind: "outstanding", minted, deadlineMs };
export const presented: AttachTokenState = { kind: "presented", minted };
export const expired: AttachTokenState = { kind: "expired", minted };
export const purge: AttachTokenEffect = { kind: "purgeToken", token };

// The journal line comes first: a journal write that fails must leave no grant behind.
export const mintedEffects: readonly AttachTokenEffect[] = [
  { kind: "recordMinted", seat, principal: attachPrincipal },
  { kind: "issueToken", token, principal: attachPrincipal, expiresAt },
  { kind: "replyMinted", minted },
];

/** The legacy's reason texts (`server/auth/Auth.kt:198-233`); the machine passes them through. */
export const breaches: readonly MintLimitBreach[] = [
  {
    limit: "outstandingGlobal",
    reason: "MINT_LEASE_EXHAUSTED: 64 outstanding attach leases (global cap)",
  },
  {
    limit: "outstandingPerSeat",
    reason: "MINT_LEASE_EXHAUSTED: 2 outstanding attach leases for seat 'builder-a' (per-seat cap)",
  },
  {
    limit: "issuanceGlobal",
    reason: "MINT_LEASE_EXHAUSTED: issuance-rate exceeded — 300 mints in the last 60000ms (global rate)",
  },
  {
    limit: "issuancePerRequesterSeat",
    reason:
      "MINT_LEASE_EXHAUSTED: issuance-rate exceeded — 30 mints in the last 60000ms " +
      "for 'host|builder-a' (per requester+seat rate)",
  },
];
