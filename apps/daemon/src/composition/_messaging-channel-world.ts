import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { unwatchedInput } from "#features/messaging/_unwatched-input.ts";
import { createChannelPacer } from "#features/messaging/channel-pacing.policy.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type {
  ChannelMessage,
  MessageChannel,
  MessageChannelOutcome,
  PreparedMessage,
} from "#features/messaging/message-channel.port.ts";
import {
  createMessagingService,
  type MessagingService,
  type SendMessageRequest,
} from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import type { SubmitPort } from "#features/messaging/submit.port.ts";
import { takeLine } from "#features/seats/_pipe-take.ts";
import { PIPE_HOLD_MS, type PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import { createScreenObserverMemory } from "#features/submit/screen-observer.memory.ts";
import { createSeatKeyboardMemory } from "#features/submit/seat-keyboard.memory.ts";
import { createSubmitService } from "#features/submit/submit.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatWorld } from "./_seat-world.ts";
import { createMessagingSubmitBridge } from "./messaging-submit-bridge.ts";
import { createSeatSubmit } from "./seat-bridges.ts";

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const DEFAULT_START_MS = 1000;

interface Terminal {
  readonly keyboard: ReturnType<typeof createSeatKeyboardMemory>;
  readonly screen: ReturnType<typeof createScreenObserverMemory>;
  readonly transcript: ReturnType<typeof createTranscriptEdgeMemory>;
  readonly turns: string[];
}

/** What an operator was typing into a seat's input box, for a world made to start with it there. */
const OPERATOR_DRAFT = "the operator's unfinished draft";

function terminal(seat: SeatName, draft: string): Terminal {
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  const transcript = createTranscriptEdgeMemory();
  const turns: string[] = [];
  let buffer = draft;
  keyboard.addSeat(seat);
  screen.show(seat, buffer);
  keyboard.onKeys((_seat, keys) => {
    if (keys.startsWith(PASTE_START)) {
      buffer += keys.slice(PASTE_START.length, -PASTE_END.length);
    } else if (keys === "\r") {
      turns.push(buffer);
      transcript.append(seat, buffer);
      buffer = "";
    }
    screen.show(seat, buffer);
  });
  return { keyboard, screen, transcript, turns };
}

interface ChannelWorld {
  readonly seat: SeatName;
  readonly messaging: MessagingService;
  send(text: string, idempotencyKey?: string): string;
  readonly channelMessages: string[];
  readonly terminal: Terminal;
  readonly repository: ReturnType<typeof createDeliveryRepositoryMemory>;
  advance(ms: number): void;
  readonly seatInput: ReturnType<typeof createSeatInputGate>;
}

/** The message's id, sent as the host's unless the request names a sender. */
function enqueue(
  messaging: MessagingService,
  request: Omit<SendMessageRequest, "sender"> & { readonly sender?: string },
): string {
  const sent = messaging.sendMessage({ sender: "host", ...request });
  if (!sent.ok) {
    throw new Error(sent.error.reason);
  }
  return sent.value.messageId;
}

/** What `deliveryStatus` says the message waits for. */
function waitsFor(messaging: MessagingService, id: string): string | undefined {
  const row = messaging.deliveryStatus(id);
  if (row === undefined) {
    throw new Error("the outbox lost the message");
  }
  return messaging.waitReasonOf(row);
}

/**
 * One pump while the seat's launcher asks under `token`: the launcher writes the line it is handed and says so on its
 * next ask. Answers that line, if it was handed one.
 */
async function pumpedWithLauncher(
  daemon: { readonly inputs: PipeInputs; readonly clock: ManualClock; readonly messaging: MessagingService },
  launcher: { readonly seat: SeatName; readonly token: string },
): Promise<string | undefined> {
  const { inputs, clock, messaging } = daemon;
  const { seat, token } = launcher;
  const asking = takeLine(inputs, { seat, token, written: undefined });
  const pumping = messaging.pump();
  const first = await Promise.race([asking, pumping.then(() => undefined)]);
  let line: string | undefined;
  if (first?.ok === true && first.value !== undefined) {
    ({ line } = first.value);
    takeLine(inputs, { seat, token, written: first.value.id }).catch(reportError);
  }
  await pumping;
  clock.advance(PIPE_HOLD_MS);
  await asking;
  return line;
}

/** The closed loop's limits, which no pipe seat's turn reads. */
const PIPE_LIMITS = { waitMs: 10, pollMs: 1 };

/** The daemon's messaging over the seats of `seatWorld`, each a Claude Code one, writing its rows to `repository`. */
function messagingOver(seatWorld: SeatWorld, repository: DeliveryRepository): MessagingService {
  const harnessOf = (): HarnessProfile => builtInProfileOf("claude");
  const { seats, screens, seatInput, clock } = seatWorld;
  const submit = createSeatSubmit({ seats, screens, seatInput, harnessOf, clock, limits: PIPE_LIMITS });
  return createMessagingService({
    watchInput: unwatchedInput,
    clock,
    seatInput,
    channels: undefined,
    repository,
    ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "unused" },
    transcripts: createTranscriptEdgeMemory(),
    maxClaimKeys: 10,
    submit: createMessagingSubmitBridge({ seats, screens, submit, harnessOf, isDaemonReady: () => true }),
  });
}

interface ChannelOptions {
  readonly identity?: Pick<SubmitPort, "liveRun" | "seatOf">;
  /** What the seat's input box holds before anything is sent: nothing, by default. */
  readonly draft?: string;
  readonly outcome?: MessageChannelOutcome | undefined;
  readonly prepareRefusal?: Extract<PreparedMessage, { readonly kind: "refused" | "waits" }> | undefined;
  /** Whether it is a pipe seat, which it is by default, or a terminal one. */
  readonly isPipe?: boolean;
  /** Whether a pipe seat takes a person's own turn, as it does by default. */
  readonly canTakePipeTurns?: boolean;
  readonly isModal?: boolean;
  readonly isPaced?: boolean;
  readonly maxOutstanding?: number;
  readonly repository?: DeliveryRepository;
  readonly startMs?: number;
  readonly pacing?: { readonly minIntervalMs: number; readonly duplicateWindowMs: number };
}

function channelFor(deps: {
  readonly seat: SeatName;
  readonly clock: ManualClock;
  readonly ui: Terminal;
  readonly options: ChannelOptions;
  readonly channelMessages: string[];
}): MessageChannel {
  const { seat, clock, ui, options, channelMessages } = deps;
  const pacer = createChannelPacer(clock.now());
  return {
    prepare: (message: ChannelMessage, outstanding: number): PreparedMessage => {
      if (options.isPaced === true || outstanding >= (options.maxOutstanding ?? Number.POSITIVE_INFINITY)) {
        return { kind: "deferred" };
      }
      if (options.prepareRefusal !== undefined) {
        return options.prepareRefusal;
      }
      const reservedAt = clock.now();
      if (options.pacing !== undefined) {
        const warm = pacer.warmAt(options.pacing);
        if (warm > reservedAt) {
          return { kind: "deferred", retryAt: warm };
        }
        const retryAt = pacer.reserve(seat, message.text, { now: reservedAt, limits: options.pacing });
        if (retryAt > reservedAt) {
          return { kind: "deferred", retryAt };
        }
      }
      return {
        kind: "ready",
        target: { sessionId: "native-recipient-session" },
        send: (): Promise<MessageChannelOutcome> => {
          channelMessages.push(message.text);
          if (options.outcome?.kind === "refused") {
            pacer.cancel(seat, reservedAt);
          }
          if (options.outcome === undefined) {
            ui.transcript.recordReceipt(seat, message.messageId);
          }
          return Promise.resolve(options.outcome ?? { kind: "sent" });
        },
      };
    },
  };
}

function world(options: ChannelOptions = {}): ChannelWorld {
  const seat = seatNamed("recipient");
  const clock = createManualClock(options.startMs ?? DEFAULT_START_MS);
  const seatInput = createSeatInputGate();
  const ui = terminal(seat, options.draft ?? "");
  const channelMessages: string[] = [];
  const submit = createSubmitService({
    clock,
    seatInput,
    keyboard: ui.keyboard,
    screen: ui.screen,
    limits: { waitMs: 10, pollMs: 1 },
  });
  const channel = channelFor({ seat, clock, ui, options, channelMessages });
  const repository = options.repository ?? createDeliveryRepositoryMemory();
  const messaging = createMessagingService({
    watchInput: unwatchedInput,
    clock,
    seatInput,
    channels: channel,
    repository,
    ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "unused" },
    transcripts: ui.transcript,
    maxClaimKeys: 10,
    submit: {
      ...options.identity,
      submit: submit.submitInHeldTurn,
      isShellSeat: () => false,
      isPipeSeat: () => options.isPipe !== false,
      takesPipeTurns: () => options.canTakePipeTurns !== false,
      isModalHeld: () => options.isModal === true,
    },
  });
  return {
    seat,
    messaging,
    channelMessages,
    terminal: ui,
    repository,
    advance: (ms: number): void => clock.advance(ms),
    seatInput,
    send: (text: string, idempotencyKey?: string): string =>
      enqueue(messaging, { recipient: seat, text, ...(idempotencyKey !== undefined && { idempotencyKey }) }),
  };
}

export { enqueue, messagingOver, OPERATOR_DRAFT, pumpedWithLauncher, waitsFor, world };
