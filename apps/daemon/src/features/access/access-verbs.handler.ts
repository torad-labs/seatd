import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { WhoamiArguments } from "@seatd/protocol/verb-whoami";
import type { SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { ATTACH_TOKEN_MINT, type IdentifyArguments } from "@seatd/protocol/verbs-session";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { formatPrincipal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { AttachMintCommand } from "./access.service.ts";
import type { MintedToken, MintRefusal } from "./attach-token.types.ts";

type AccessContext = VerbContext<AccessVerbPorts>;

/**
 * `identify` on a token that names no live seat: unknown, empty, the host's, a role's, an attach
 * token, or a seat's revoked at its exit (docs/architecture.md section 3). One text for all, so
 * the answer says nothing about which kind of token it was.
 */
function noLiveSeatFailure(): WireFailure {
  return { code: "PRINCIPAL_DENIED", reason: "token does not name a live seat" };
}

/**
 * The seat field's value: a seat's bare name, the one it is called by now when it was renamed while its process runs
 * (docs/architecture.md section 5), else the principal's spelling.
 */
function whoamiSeatOf(context: AccessContext): string {
  const { principal } = context;
  if (principal.kind === "seat") {
    return context.features.seats.nameOf(principal.seat);
  }
  return formatPrincipal(principal);
}

/**
 * Who the caller's token says it is. Asked with `kind`, the reply names the principal's kind after its
 * seat field, so a seat named `host` is told from the host (docs/agent-integration.md section 4.1).
 */
function runWhoami(context: AccessContext, args: WhoamiArguments): Promise<VerbReply> {
  const { principal } = context;
  const seat = whoamiSeatOf(context);
  if (args.isKindAsked) {
    return Promise.resolve({ kind: "reply", result: { seat, kind: principal.kind } });
  }
  return Promise.resolve({ kind: "reply", result: { seat } });
}

/** Which live seat a token names, so a client can tell whose a frame was. The token never reaches a log. */
function runIdentify(context: AccessContext, args: IdentifyArguments): Promise<VerbReply> {
  const seat = context.features.access.identify(args.token);
  if (seat === undefined) {
    return Promise.resolve({ kind: "refused", failure: noLiveSeatFailure() });
  }
  return Promise.resolve({ kind: "reply", result: { seat: context.features.seats.nameOf(seat) } });
}

function runMint(context: AccessContext, args: SeatArguments): Promise<VerbReply> {
  const { features, principal } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const command: AttachMintCommand = {
    requester: principal,
    seat: seat.value,
    isSeatLive: features.seats.isAttachable(seat.value),
    isQuiesced: features.daemon.isQuiesced(),
  };
  const minted = features.access.mintAttachToken(command);
  if (!minted.ok) {
    return Promise.resolve({ kind: "refused", failure: mintFailureOf(minted.error) });
  }
  return Promise.resolve({
    kind: "reply",
    result: {
      token: minted.value.token,
      principal: formatPrincipal(minted.value.principal),
      seat: minted.value.seat,
      mintId: minted.value.mintId,
      expiresAtMs: minted.value.expiresAt,
    },
  });
}

export function mintFailureOf(refusal: MintRefusal): WireFailure {
  switch (refusal.kind) {
    case "attachRequester":
      return { code: "PRINCIPAL_DENIED", reason: refusal.reason };
    case "quiesced":
    case "limitReached":
      return { code: "BACKEND_DENIED", reason: refusal.reason };
    case "seatNotLive":
      return { code: "UNKNOWN_SEAT", reason: refusal.reason };
    default: {
      const unreachable: never = refusal;
      throw new Error(`unreachable mint refusal ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * The access block: who the caller is, which seat a token names, and an attach token's mint. It needs
 * access itself, whether a seat is live, and whether the daemon is quiesced, which the root hands in.
 */
export interface AccessVerbPorts {
  readonly access: {
    /** The live seat a token names, without spending it, or undefined (docs/architecture.md section 3). */
    identify(token: string): SeatName | undefined;
    mintAttachToken(command: AttachMintCommand): Result<MintedToken, MintRefusal>;
  };
  readonly seats: {
    /** Whether the seat is starting or running; a seat being killed takes no new attach token. */
    isAttachable(seat: SeatName): boolean;
    /** What a seat is called now: its launched name, or the one a rename gave it while it runs. */
    nameOf(seat: SeatName): SeatName;
  };
  readonly daemon: { isQuiesced(): boolean };
}

/** The access block's verbs, keyed by the protocol table's names. */
export interface AccessVerbs {
  readonly whoami: VerbHandler<WhoamiArguments, VerbReply>;
  readonly identify: VerbHandler<IdentifyArguments, VerbReply>;
  readonly [ATTACH_TOKEN_MINT]: VerbHandler<SeatArguments, VerbReply>;
}

export function accessVerbs(features: AccessVerbPorts): AccessVerbs {
  return {
    whoami: handlerOf(features, { run: runWhoami }),
    identify: handlerOf(features, { run: runIdentify }),
    [ATTACH_TOKEN_MINT]: handlerOf(features, { run: runMint }),
  };
}
