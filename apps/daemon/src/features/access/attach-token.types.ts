import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** Which mint limit a refused mint hit (`server/auth/Auth.kt:34-47`). */
export type MintLimit =
  | "outstandingGlobal"
  | "outstandingPerSeat"
  | "issuanceGlobal"
  | "issuancePerRequesterSeat";

/**
 * The counters live beside the machine, in the token service. It tells the machine which limit, if
 * any, a mint would break, with the legacy's `MINT_LEASE_EXHAUSTED: ...` reason text.
 */
export interface MintLimitBreach {
  readonly limit: MintLimit;
  readonly reason: string;
}

export interface MintRequest {
  readonly requester: Principal;
  readonly seat: SeatName;
  readonly isSeatLive: boolean;
  readonly isQuiesced: boolean;
  readonly breach: MintLimitBreach | undefined;
  /** 64 hex characters from `IdSource.token(32)`. */
  readonly token: string;
  /** 16 hex characters from `IdSource.token(8)`. */
  readonly mintId: string;
  /** Wall time in ms. It only stamps the reply's `expiresAt`; no rule is judged against it. */
  readonly wallMs: number;
  /** Monotonic ms. The lease's deadline is counted from here, so a wall-clock step cannot move it. */
  readonly monotonicMs: number;
  /** 60 s in the legacy (`Auth.kt:25`). */
  readonly lifetimeMs: number;
}

/** Why a mint was refused. The comment on each names the wire code the server maps it to. */
export type MintRefusal =
  /** PRINCIPAL_DENIED: an attach principal asked, and a minted capability mints no more. */
  | { readonly kind: "attachRequester"; readonly reason: string }
  /** BACKEND_DENIED */
  | { readonly kind: "quiesced"; readonly reason: string }
  /** UNKNOWN_SEAT */
  | { readonly kind: "seatNotLive"; readonly reason: string }
  /** BACKEND_DENIED */
  | { readonly kind: "limitReached"; readonly limit: MintLimit; readonly reason: string };

export interface MintedToken {
  readonly token: string;
  readonly principal: Principal;
  readonly seat: SeatName;
  readonly mintId: string;
  /** Wall time in ms, the `expiresAtMs` of the reply. The lease is judged on its monotonic deadline instead. */
  readonly expiresAt: number;
}

export type AttachTokenState =
  | { readonly kind: "none" }
  /** `deadlineMs` is monotonic ms: the lease is live up to and including it. */
  | { readonly kind: "outstanding"; readonly minted: MintedToken; readonly deadlineMs: number }
  /** Presented once and purged. The connection it authenticated is still live. */
  | { readonly kind: "presented"; readonly minted: MintedToken }
  | { readonly kind: "expired"; readonly minted: MintedToken };

export type AttachTokenInput =
  | { readonly kind: "mintRequested"; readonly request: MintRequest }
  /** A connection presented the token as its first frame. `at` is monotonic ms. */
  | { readonly kind: "presented"; readonly at: number }
  /** The sweep's clock reading, in monotonic ms. */
  | { readonly kind: "tick"; readonly now: number }
  | { readonly kind: "seatExited" }
  /** The connection the token authenticated closed. */
  | { readonly kind: "connectionClosed" };

export type AttachTokenEffect =
  | {
      readonly kind: "issueToken";
      readonly token: string;
      readonly principal: Principal;
      readonly expiresAt: number;
    }
  /**
   * Append `attach_token_minted` to the journal, after the caps passed (`server/Dispatch.kt:1338-1345`).
   * It comes before `issueToken`, so a journal write that fails leaves no grant behind.
   */
  | { readonly kind: "recordMinted"; readonly seat: SeatName; readonly principal: Principal }
  | { readonly kind: "replyMinted"; readonly minted: MintedToken }
  | { readonly kind: "refuseMint"; readonly refusal: MintRefusal }
  /** Drop every trace of the token, so it can never authenticate again (`Auth.kt:263-268`). */
  | { readonly kind: "purgeToken"; readonly token: string }
  | { readonly kind: "acceptConnection"; readonly principal: Principal }
  /** Reply `PRINCIPAL_DENIED`, as for any token that does not resolve. */
  | { readonly kind: "refuseConnection" }
  | { readonly kind: "closeConnection"; readonly principal: Principal }
  /** Forget the consumed token's revocation binding (`server/SocketServer.kt:1026`). */
  | { readonly kind: "releaseSession"; readonly principal: Principal }
  | {
      readonly kind: "rejected";
      readonly event: AttachTokenInput["kind"];
      readonly state: AttachTokenState["kind"];
    };

export interface AttachTokenTransition {
  readonly state: AttachTokenState;
  readonly effects: readonly AttachTokenEffect[];
}
