import type { StartForm } from "@seatd/host/process-start";
import { createClaudePeerSender, peerTranscriptText } from "#adapters/transcripts/claude-peer.adapter.ts";
import { findClaudePeer } from "#adapters/transcripts/claude-peer-target.adapter.ts";
import type { ProcessObserver, ProcessOwner } from "#adapters/transcripts/process-observation.types.ts";
import { resolveOwnedTranscriptLayout } from "#adapters/transcripts/transcript-layout.adapter.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { createChannelPacer } from "#features/messaging/channel-pacing.policy.ts";
import type {
  ChannelMessage,
  ChannelWait,
  MessageChannel,
  MessageChannelOutcome,
  PreparedMessage,
} from "#features/messaging/message-channel.port.ts";
import type { PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import type { SessionIdentity, SessionTarget } from "#features/sessions/session-identity.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { launcherWait, type PipeFallback, selectPipePeer, sendOverPipe } from "./message-channel-pipe.ts";

interface MessageChannelDeps {
  readonly clock: Pick<Clock, "now">;
  readonly homeDir: string;
  readonly observer: ProcessObserver;
  readonly sessions: Pick<SessionIdentity, "sessionTarget">;
  readonly pipeInputs?: Pick<PipeInputs, "offer" | "refusalOf"> | undefined;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  isPipeSeat(seat: SeatName): boolean;
  processOf(seat: SeatName): ProcessOwner | undefined;
  envOf(seat: SeatName): Readonly<Record<string, string>>;
  /** The pid space this daemon lives in, as harnesses write it in their records (HostFacts' `pidDomain`). */
  readonly pidDomain: string | undefined;
}
type PeerSend = Parameters<ReturnType<typeof createClaudePeerSender>["send"]>[0];
type SelectedPeer =
  | { readonly kind: "selected"; readonly key: string; readonly request: PeerSend }
  | PipeFallback
  | { readonly kind: "refused"; readonly reason: string; readonly retryable?: true };

function sameSelection(before: SessionTarget, now: SessionTarget, sessionId: string): boolean {
  if (before.kind === "selected") {
    return now.kind === "selected" && now.sessionId === sessionId && now.selection === before.selection;
  }
  return before.kind === "unbound" && now.kind === "unbound";
}

function isOwnerCurrent(
  deps: MessageChannelDeps,
  seat: SeatName,
  context: {
    readonly owner: ProcessOwner;
    readonly inspected: SessionTarget;
    readonly sessionId: string;
    isLayoutCurrent(): boolean;
    isTargetCurrent(): boolean;
  },
): boolean {
  if (!(context.isLayoutCurrent() && context.isTargetCurrent())) {
    return false;
  }
  const current = deps.processOf(seat);
  if (
    current?.pid !== context.owner.pid ||
    current.scope !== context.owner.scope ||
    current.startedAtMs !== context.owner.startedAtMs
  ) {
    return false;
  }
  return sameSelection(context.inspected, deps.sessions.sessionTarget(seat), context.sessionId);
}

function peerRequestOf(
  deps: MessageChannelDeps,
  message: ChannelMessage,
  context: {
    readonly owner: ProcessOwner;
    readonly inspected: SessionTarget;
    isLayoutCurrent(): boolean;
    readonly target: NonNullable<ReturnType<typeof findClaudePeer>>;
  },
): PeerSend {
  return {
    ...context.target,
    text: message.text,
    messageId: message.messageId,
    isCurrent: (): boolean =>
      isOwnerCurrent(deps, message.recipient, {
        owner: context.owner,
        inspected: context.inspected,
        sessionId: context.target.sessionId,
        isLayoutCurrent: context.isLayoutCurrent,
        isTargetCurrent: context.target.isCurrent,
      }),
  };
}

function fallbackOrRefuse(
  deps: MessageChannelDeps,
  message: ChannelMessage,
  context: {
    readonly owner: ProcessOwner;
    readonly inspected: SessionTarget;
    readonly recordsDir: string;
    readonly sessionId: string | undefined;
    readonly procStartForms: readonly StartForm[] | undefined;
    isLayoutCurrent(): boolean;
  },
): SelectedPeer {
  return (
    selectPipePeer(message, {
      observer: deps.observer,
      pidDomain: deps.pidDomain,
      isPipeSeat: deps.isPipeSeat(message.recipient),
      pipeTurn: deps.harnessOf(message.recipient)?.pipeTurn,
      owner: context.owner,
      recordsDir: context.recordsDir,
      sessionId: context.sessionId,
      procStartForms: context.procStartForms,
      isOwnerCurrent: (bridgeSessionId: string, isTargetCurrent: () => boolean): boolean =>
        isOwnerCurrent(deps, message.recipient, {
          owner: context.owner,
          inspected: context.inspected,
          sessionId: bridgeSessionId,
          isLayoutCurrent: context.isLayoutCurrent,
          isTargetCurrent,
        }),
    }) ?? {
      kind: "refused",
      reason: "native inbox registration is missing, stale or ambiguous",
      retryable: true,
    }
  );
}

function selectPeer(deps: MessageChannelDeps, message: ChannelMessage): SelectedPeer {
  const inspected = deps.sessions.sessionTarget(message.recipient);
  if (inspected.kind === "blocked") {
    return { kind: "refused", reason: inspected.reason, retryable: true };
  }
  const owner = deps.processOf(message.recipient);
  const resolved = resolveOwnedTranscriptLayout(deps.harnessOf(message.recipient)?.transcripts, {
    homeDir: deps.homeDir,
    env: deps.envOf(message.recipient),
    observer: deps.observer,
    owner,
  });
  const layout = resolved?.layout;
  if (resolved === undefined || layout?.format !== "processRecords" || owner === undefined) {
    return {
      kind: "refused",
      reason: "native message session identity is not uniquely known",
      retryable: true,
    };
  }
  let sessionId: string | undefined;
  if (inspected.kind === "selected") {
    ({ sessionId } = inspected);
  }
  const target = findClaudePeer(
    {
      recordsDir: layout.recordsDir,
      owner,
      sessionId,
      pidDomain: deps.pidDomain,
      procStartForms: layout.procStartForms,
    },
    deps.observer,
  );
  if (target === undefined) {
    return fallbackOrRefuse(deps, message, {
      owner,
      inspected,
      recordsDir: layout.recordsDir,
      sessionId,
      procStartForms: layout.procStartForms,
      isLayoutCurrent: resolved.isCurrent,
    });
  }
  return {
    kind: "selected",
    key: JSON.stringify([layout.recordsDir, target.sessionId]),
    request: peerRequestOf(deps, message, {
      owner,
      inspected,
      isLayoutCurrent: resolved.isCurrent,
      target,
    }),
  };
}

/** How a message goes now: to the program's own socket, or through its launcher, once that takes a line. */
function selectRoute(deps: MessageChannelDeps, message: ChannelMessage): SelectedPeer | ChannelWait {
  const selected = selectPeer(deps, message);
  if (selected.kind !== "selected" && deps.isPipeSeat(message.recipient)) {
    return launcherWait(message, deps.pipeInputs, deps.harnessOf(message.recipient)?.pipeTurn) ?? selected;
  }
  return selected;
}

function escapedReceipt(
  receipt: { readonly text: string; readonly at: number } | undefined,
): { readonly text: string; readonly at: number } | undefined {
  if (receipt === undefined) {
    return undefined;
  }
  return { ...receipt, text: peerTranscriptText(receipt.text) };
}

function readyChannelMessage(
  deps: MessageChannelDeps,
  selected: Exclude<SelectedPeer, { readonly kind: "refused" }>,
  context: {
    readonly sender: ReturnType<typeof createClaudePeerSender>;
    readonly pacer: ReturnType<typeof createChannelPacer>;
    readonly recipient: SeatName;
    readonly reservedAt: number;
  },
): PreparedMessage {
  let used = false;
  let sessionId: string;
  if (selected.kind === "pipe") {
    ({ sessionId } = selected);
  } else {
    ({ sessionId } = selected.request);
  }
  return {
    kind: "ready",
    target: { sessionId },
    send: async (): Promise<MessageChannelOutcome> => {
      if (used) {
        return { kind: "refused", reason: "native reservation was already used" };
      }
      used = true;
      let outcome: MessageChannelOutcome;
      if (selected.kind === "pipe" && deps.pipeInputs !== undefined) {
        outcome = await sendOverPipe(deps.pipeInputs, context.recipient, { fallback: selected });
      } else if (selected.kind === "selected") {
        outcome = await context.sender.send(selected.request);
      } else {
        outcome = { kind: "refused", reason: "pipe seat launcher is unavailable", retryable: true };
      }
      if (outcome.kind === "refused" || outcome.kind === "waits") {
        context.pacer.cancel(selected.key, context.reservedAt);
      }
      return outcome;
    },
  };
}

function createMessageChannels(deps: MessageChannelDeps): MessageChannel {
  const sender = createClaudePeerSender();
  const pacer = createChannelPacer(deps.clock.now());
  return {
    // A terminal seat is typed into, a person's own turn (29-native-messaging.md). A pipe seat has no terminal,
    // so its program's own inbox, the protocol its profile names, is how a message reaches it (docs/architecture.md).
    supports: (seat: SeatName): boolean =>
      deps.isPipeSeat(seat) && deps.harnessOf(seat)?.messageChannel === "claudePeer",
    prepare: (
      message: ChannelMessage,
      outstanding: number,
      receipt?: { readonly text: string; readonly at: number },
    ): PreparedMessage => {
      if (deps.harnessOf(message.recipient)?.messageChannel !== "claudePeer") {
        return { kind: "refused", reason: "native inbox: the program's profile names none" };
      }
      const limits = deps.harnessOf(message.recipient)?.messagePacing;
      if (limits === undefined) {
        return { kind: "refused", reason: "native channel needs configured messagePacing" };
      }
      const reservedAt = deps.clock.now();
      if (outstanding >= limits.maxOutstanding || pacer.isColdStarting(reservedAt, limits)) {
        return { kind: "deferred" };
      }
      const selected = selectRoute(deps, message);
      if (selected.kind === "refused" || selected.kind === "waits") {
        return selected;
      }
      if (
        !pacer.reserve(selected.key, peerTranscriptText(message.text), {
          now: reservedAt,
          limits,
          receipt: escapedReceipt(receipt),
        })
      ) {
        return { kind: "deferred" };
      }
      // Freeze the checked target before durable intent; never resolve it again to a neighbor.
      return readyChannelMessage(deps, selected, {
        sender,
        pacer,
        recipient: message.recipient,
        reservedAt,
      });
    },
  };
}

export { createMessageChannels };
