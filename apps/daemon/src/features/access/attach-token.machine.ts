import { hasHostRights, type Principal } from "#kernel/principal.ts";
import type {
  AttachTokenEffect,
  AttachTokenInput,
  AttachTokenState,
  AttachTokenTransition,
  MintedToken,
  MintRefusal,
  MintRequest,
} from "./attach-token.types.ts";

/**
 * The guards in the legacy's order: authorization, the quiesce gate, a live seat, then the caps. The
 * journal line comes before the grant, so a journal write that fails issues nothing.
 */
function mint(request: MintRequest): AttachTokenTransition {
  const refusal = refusalOf(request);
  if (refusal !== undefined) {
    return { state: { kind: "none" }, effects: [{ kind: "refuseMint", refusal }] };
  }
  const { token, seat, mintId } = request;
  const principal: Principal = { kind: "attach", seat, mintId };
  const minted: MintedToken = {
    token,
    principal,
    seat,
    mintId,
    expiresAt: request.wallMs + request.lifetimeMs,
  };
  return {
    state: { kind: "outstanding", minted, deadlineMs: request.monotonicMs + request.lifetimeMs },
    effects: [
      { kind: "recordMinted", seat, principal },
      { kind: "issueToken", token, principal, expiresAt: minted.expiresAt },
      { kind: "replyMinted", minted },
    ],
  };
}

function refusalOf(request: MintRequest): MintRefusal | undefined {
  const { requester } = request;
  if (!hasHostRights(requester)) {
    const reason = "attach: principal is seat-scoped interactive — attach_token_mint is outside its verb set";
    return { kind: "attachRequester", reason };
  }
  if (request.isQuiesced) {
    return { kind: "quiesced", reason: "server is quiesced — not accepting new frames" };
  }
  if (!request.isSeatLive) {
    return { kind: "seatNotLive", reason: `no screen for seat: ${request.seat}` };
  }
  if (request.breach !== undefined) {
    return { kind: "limitReached", limit: request.breach.limit, reason: request.breach.reason };
  }
  return undefined;
}

function outstanding(
  state: Extract<AttachTokenState, { kind: "outstanding" }>,
  event: AttachTokenInput,
): AttachTokenTransition {
  const { minted } = state;
  const purge: AttachTokenEffect = { kind: "purgeToken", token: minted.token };
  switch (event.kind) {
    case "presented":
      // Live up to and including the expiry instant (`Auth.kt:291`).
      if (event.at <= state.deadlineMs) {
        return {
          state: { kind: "presented", minted },
          effects: [purge, { kind: "acceptConnection", principal: minted.principal }],
        };
      }
      return { state: { kind: "expired", minted }, effects: [purge, { kind: "refuseConnection" }] };
    case "tick":
      // The sweep drops a token only once its expiry has passed (`Auth.kt:249`).
      if (event.now > state.deadlineMs) {
        return { state: { kind: "expired", minted }, effects: [purge] };
      }
      return { state, effects: [] };
    case "seatExited":
      // Revoking a seat closes its attach tokens too (05-ports.md, `SeatCredentials.revoke`).
      return { state: { kind: "expired", minted }, effects: [purge] };
    default:
      return rejected(state, event);
  }
}

function presented(
  state: Extract<AttachTokenState, { kind: "presented" }>,
  event: AttachTokenInput,
): AttachTokenTransition {
  const { principal } = state.minted;
  switch (event.kind) {
    case "presented":
      // Single use: a second presentation finds nothing to resolve.
      return { state, effects: [{ kind: "refuseConnection" }] };
    case "tick":
      // The lifetime bounds mint to first connect, not the session it opened.
      return { state, effects: [] };
    case "seatExited":
      return {
        state: { kind: "expired", minted: state.minted },
        effects: [
          { kind: "closeConnection", principal },
          { kind: "releaseSession", principal },
        ],
      };
    case "connectionClosed":
      return {
        state: { kind: "expired", minted: state.minted },
        effects: [{ kind: "releaseSession", principal }],
      };
    default:
      return rejected(state, event);
  }
}

function expired(
  state: Extract<AttachTokenState, { kind: "expired" }>,
  event: AttachTokenInput,
): AttachTokenTransition {
  switch (event.kind) {
    case "presented":
      return { state, effects: [{ kind: "refuseConnection" }] };
    case "tick":
    case "seatExited":
    case "connectionClosed":
      // Already purged and released; the close of a connection the seat's exit ended lands here.
      return { state, effects: [] };
    default:
      return rejected(state, event);
  }
}

function rejected(state: AttachTokenState, event: AttachTokenInput): AttachTokenTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

/**
 * One attach token (06-state-machines.md section 7, `server/auth/Auth.kt`): minted for the host, a
 * role or a seat, on a live seat, good for one connection within its lifetime, purged the moment it is first
 * presented, whether that connect succeeds or not (`Auth.kt:274-294`). The lifetime is a deadline in
 * monotonic ms, so the times its events carry are monotonic too; wall time reaches the machine only
 * to stamp the reply.
 */
export function transitionAttachToken(
  state: AttachTokenState,
  event: AttachTokenInput,
): AttachTokenTransition {
  switch (state.kind) {
    case "none":
      if (event.kind === "mintRequested") {
        return mint(event.request);
      }
      return rejected(state, event);
    case "outstanding":
      return outstanding(state, event);
    case "presented":
      return presented(state, event);
    case "expired":
      return expired(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unknown attach token state ${JSON.stringify(unreachable)}`);
    }
  }
}
