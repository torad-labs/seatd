import type { StartForm } from "@seatd/host/process-start";
import { MAX_FRAME_BYTES, validatePeerMessageContent } from "#adapters/transcripts/claude-peer.adapter.ts";
import { findPipeBridgePeer } from "#adapters/transcripts/pipe-bridge-target.adapter.ts";
import type { ProcessObserver, ProcessOwner } from "#adapters/transcripts/process-observation.types.ts";
import type { PipeTurn } from "#features/harnesses/pipe-turn.policy.ts";
import { pipeTurnLine } from "#features/harnesses/pipe-turn.policy.ts";
import type {
  ChannelMessage,
  ChannelWait,
  MessageChannelOutcome,
} from "#features/messaging/message-channel.port.ts";
import type { PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { launcherWaitOf } from "./pipe-turn-submit.ts";

/*
 * Verified `pipeTurn` delivery for `seatd-pipe --agy` / `--codex` Desktop pipe seats, and the only way the daemon
 * reaches them: the bridge serves a peer socket for other senders, where it cannot read who connected, so the
 * daemon's own message never goes there (`peerRouteOf`). Verifies the seat's exact `bridge: "seatd-pipe"` process
 * record, enforces peer content/frame validation, stamps verified peer `origin` for native transcript receipt
 * confirmation, and revalidates ownership immediately before writing.
 */

const encoder = new TextEncoder();
const MESSAGE_ID_KEY = "msg_id";

interface PipeFallback {
  readonly kind: "pipe";
  readonly key: string;
  readonly sessionId: string;
  /** The session the message was sent to, as its row stores it, which alone may take the line. */
  readonly session: EpisodeId | undefined;
  readonly line: string;
  isCurrent(): boolean;
}

type PipeFallbackSelection =
  | PipeFallback
  | { readonly kind: "refused"; readonly reason: string; readonly retryable?: true };

interface PipeFallbackContext {
  readonly observer: ProcessObserver;
  readonly pidDomain: string | undefined;
  readonly isPipeSeat: boolean;
  readonly pipeTurn: PipeTurn | undefined;
  readonly owner: ProcessOwner;
  readonly recordsDir: string;
  readonly sessionId: string | undefined;
  readonly procStartForms: readonly StartForm[] | undefined;
  isOwnerCurrent(sessionId: string, isTargetCurrent: () => boolean): boolean;
}

function buildPipeBridgeLine(
  turn: PipeTurn,
  message: ChannelMessage,
  bridge: { readonly pid: number; readonly procStart: string },
): { readonly ok: true; readonly line: string } | { readonly ok: false; readonly reason: string } {
  try {
    const content = validatePeerMessageContent(message.text);
    const origin = {
      kind: "peer",
      [MESSAGE_ID_KEY]: message.messageId,
      verifiedPeerPid: bridge.pid,
      verifiedPeerProcStart: bridge.procStart,
    };
    const line = pipeTurnLine(turn, content, { origin });
    if (encoder.encode(line).byteLength > MAX_FRAME_BYTES) {
      return {
        ok: false,
        reason: "native inbox validation failed: native message exceeds the peer frame limit",
      };
    }
    return { ok: true, line };
  } catch (error) {
    if (error instanceof Error) {
      return { ok: false, reason: `native inbox validation failed: ${error.message}` };
    }
    return { ok: false, reason: "native inbox or message failed validation" };
  }
}

/**
 * Selects verified `pipeTurn` delivery for the seat's process whose record's route is the pipe input. Whether the
 * launcher takes a line now is the caller's to ask.
 */
function selectPipePeer(
  message: ChannelMessage,
  context: PipeFallbackContext,
): PipeFallbackSelection | undefined {
  if (!context.isPipeSeat || context.pipeTurn === undefined) {
    return undefined;
  }
  const bridge = findPipeBridgePeer(
    {
      recordsDir: context.recordsDir,
      owner: context.owner,
      sessionId: context.sessionId,
      pidDomain: context.pidDomain,
      procStartForms: context.procStartForms,
    },
    context.observer,
  );
  if (bridge === undefined) {
    return undefined;
  }
  const built = buildPipeBridgeLine(context.pipeTurn, message, bridge);
  if (!built.ok) {
    return { kind: "refused", reason: built.reason };
  }
  return {
    kind: "pipe",
    key: JSON.stringify([context.recordsDir, bridge.sessionId]),
    sessionId: bridge.sessionId,
    session: message.session,
    line: built.line,
    isCurrent: (): boolean => context.isOwnerCurrent(bridge.sessionId, bridge.isCurrent),
  };
}

/**
 * What a message to a pipe seat waits for when its launcher takes no line now. It comes before any refusal: while the
 * launcher replaces its program or reconnects, the program's records are missing too.
 */
function launcherWait(
  message: ChannelMessage,
  pipeInputs: Pick<PipeInputs, "refusalOf"> | undefined,
  pipeTurn: PipeTurn | undefined,
): ChannelWait | undefined {
  if (pipeInputs === undefined || pipeTurn === undefined) {
    return undefined;
  }
  const wait = launcherWaitOf(pipeInputs, message.recipient, message.session);
  return wait && { kind: "waits", ...wait };
}

/** Revalidates ownership and offers the verified peer-origin `pipeTurn` line to the seat's launcher. */
async function sendOverPipe(
  pipeInputs: Pick<PipeInputs, "offer">,
  seat: SeatName,
  options: { readonly fallback: PipeFallback },
): Promise<MessageChannelOutcome> {
  if (!options.fallback.isCurrent()) {
    return {
      kind: "refused",
      reason: "native session ownership could not be revalidated before writing",
      retryable: true,
    };
  }
  const offered = await pipeInputs.offer(seat, options.fallback.line, { session: options.fallback.session });
  if (offered.kind === "written") {
    return { kind: "sent" };
  }
  if (offered.kind === "notTaken" && offered.wait !== undefined) {
    return { kind: "waits", wait: offered.wait, reason: offered.reason };
  }
  if (offered.kind === "notTaken") {
    return { kind: "refused", reason: offered.reason, retryable: true };
  }
  return { kind: "uncertain", reason: "pipe seat launcher did not confirm write" };
}

export type { PipeFallback };
export { launcherWait, selectPipePeer, sendOverPipe };
