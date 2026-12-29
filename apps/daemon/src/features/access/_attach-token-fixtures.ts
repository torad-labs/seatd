import { seatNamed } from "#kernel/_seat-names.ts";
import type { Principal } from "#kernel/principal.ts";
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

export const seat = seatNamed("builder-a");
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
  { kind: "issueToken", token, principal: attachPrincipal },
  { kind: "replyMinted", minted },
];

/** The legacy's reason text (`server/auth/Auth.kt:198-233`); the machine passes any limit's through as it is. */
export const breach: MintLimitBreach = {
  limit: "outstandingGlobal",
  reason: "MINT_LEASE_EXHAUSTED: 64 outstanding attach leases (global cap)",
};
