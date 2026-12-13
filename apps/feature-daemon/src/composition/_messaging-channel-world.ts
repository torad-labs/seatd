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
import { createScreenObserverMemory } from "#features/submit/screen-observer.memory.ts";
import { createSeatKeyboardMemory } from "#features/submit/seat-keyboard.memory.ts";
import { createSubmitService } from "#features/submit/submit.service.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { seatName } from "./server-world/_messaging-world.ts";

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

function enqueue(messaging: MessagingService, request: SendMessageRequest): string {
  const sent = messaging.sendMessage(request);
  if (!sent.ok) {
    throw new Error(sent.error.reason);
  }
  return sent.value.messageId;
}

interface ChannelOptions {
  readonly identity?: Pick<SubmitPort, "liveRun" | "seatOf">;
  /** What the seat's input box holds before anything is sent: nothing, by default. */
  readonly draft?: string;
  readonly outcome?: MessageChannelOutcome | undefined;
  readonly prepareRefusal?: { readonly reason: string; readonly retryable: true };
  readonly hasChannel?: boolean;
  readonly isModal?: boolean;
  readonly isPipe?: boolean;
  readonly isPaced?: boolean;
  readonly maxOutstanding?: number;
  readonly repository?: DeliveryRepository;
  readonly startMs?: number;
  readonly pacing?: { readonly minIntervalMs: number; readonly duplicateWindowMs: number };
}

function channelFor(deps: {
  readonly seat: SeatName;
  readonly clock: ReturnType<typeof createManualClock>;
  readonly ui: Terminal;
  readonly options: ChannelOptions;
  readonly channelMessages: string[];
}): MessageChannel {
  const { seat, clock, ui, options, channelMessages } = deps;
  const pacer = createChannelPacer(clock.now());
  return {
    supports: () => options.hasChannel !== false,
    prepare: (message: ChannelMessage, outstanding: number): PreparedMessage => {
      if (options.isPaced === true || outstanding >= (options.maxOutstanding ?? Number.POSITIVE_INFINITY)) {
        return { kind: "deferred" };
      }
      if (options.prepareRefusal !== undefined) {
        return { kind: "refused", ...options.prepareRefusal };
      }
      const reservedAt = clock.now();
      if (
        options.pacing !== undefined &&
        !pacer.reserve(seat, message.text, { now: reservedAt, limits: options.pacing })
      ) {
        return { kind: "deferred" };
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
  const seat = seatName("recipient");
  const clock = createManualClock({ startMs: options.startMs ?? DEFAULT_START_MS });
  const seatInput = createSeatInputGate();
  const ui = terminal(seat, options.draft ?? "");
  const channelMessages: string[] = [];
  const submit = createSubmitService({
    clock,
    seatInput,
    keyboard: ui.keyboard,
    screen: ui.screen,
    limits: { waitMs: 10, pollMs: 1, maxAttempts: 3 },
  });
  const channel = channelFor({ seat, clock, ui, options, channelMessages });
  const repository = options.repository ?? createDeliveryRepositoryMemory();
  const messaging = createMessagingService({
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
      isPipeSeat: () => options.isPipe === true,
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
    send: (text: string, idempotencyKey?: string): string => {
      const request: { recipient: string; text: string; idempotencyKey?: string } = { recipient: seat, text };
      if (idempotencyKey !== undefined) {
        request.idempotencyKey = idempotencyKey;
      }
      return enqueue(messaging, request);
    },
  };
}

export { enqueue, OPERATOR_DRAFT, world };
