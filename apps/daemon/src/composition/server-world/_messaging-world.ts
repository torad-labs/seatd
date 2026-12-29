import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { SendReceipt } from "#features/messaging/delivery.types.ts";
import type { MessagingService, SendMessageRequest } from "#features/messaging/messaging.service.ts";
import {
  createTranscriptEdgeMemory,
  type TranscriptEdgeMemory,
} from "#features/messaging/messaging-edges.memory.ts";
import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { settle as settleTurns } from "#kernel/_settle.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type AgentControls, runAgentProgram } from "./_messaging-agent.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";
import { createCountingIdSource } from "./memory-doubles.memory.ts";

/*
 * The messaging service as the daemon runs it: the memory world's real seat, screen and submit
 * services, wired to messaging as the root wires them, with the daemon booted to ready. A paste is
 * the real closed loop typing into a seat's terminal, and an agent program at the PTY edge answers
 * it the way a coding agent's TUI does (`_messaging-agent.ts`). The faults a test asks for are that
 * program's, or the disk's (the outbox and the transcript files), the screen library's, or the PTY's.
 */

/** More seats than any messaging test spawns. */
const MAX_SEATS = 64;
/** When the first daemon starts, on the wall clock. */
const START_MS = 1000;
/** How many turns `settle` lets the promises able to run take. */
const SETTLE_TURNS = 200;

/** What a test may say about the seat it spawns. */
interface SeatOptions {
  readonly provider?: string;
}

/** A seat the daemon spawned, as it was asked for, so a restarted daemon spawns it again. */
interface SpawnedSeat {
  readonly raw: string;
  readonly options: SeatOptions | undefined;
}

/** What a restarted daemon keeps from the one before it: the machine and its disk. */
interface Machine {
  openOutbox(): DeliveryRepository;
  readonly transcripts: TranscriptEdgeMemory;
  readonly ids: IdSource;
  /** The claim-cache bound every daemon on this machine is configured with, a restarted one too. */
  readonly maxClaimKeys: number | undefined;
}

/** What one daemon holds as its seats are spawned. */
interface DaemonRun {
  readonly features: MemoryFeatures;
  readonly pasted: PastedText[];
  readonly terminals: Map<SeatName, AgentTerminal>;
  readonly spawned: SpawnedSeat[];
}

function claimKeyBound(maxClaimKeys: number | undefined): { readonly maxClaimKeys?: number } {
  if (maxClaimKeys === undefined) {
    return {};
  }
  return { maxClaimKeys };
}

/** The program in the seat's terminal, which draws into the seat's process and reads what is written to it. */
function runAgentTerminal(
  features: MemoryFeatures,
  { seat, process }: { readonly seat: SeatName; readonly process: MemoryProcess },
  pasted: PastedText[],
): AgentTerminal {
  const { pid } = process;
  const controls = runAgentProgram({
    host: {
      emit: (chunk: Uint8Array): void => {
        process.emit(chunk);
      },
      runProgram: (onInput: (bytes: Uint8Array) => void): void => {
        features.launcher.runProgram(pid, onInput);
      },
    },
    onPaste: (text: string): void => {
      pasted.push({ seat, text });
    },
  });
  return { seat, pid, ...controls };
}

function typedKeys(features: MemoryFeatures, raw: string): string {
  const process = features.processOf(seatNamed(raw));
  const replies = new Set(process.replies);
  const decoder = new TextDecoder();
  return process.written
    .filter((chunk) => !replies.has(chunk))
    .map((chunk) => decoder.decode(chunk, { stream: true }))
    .join("");
}

function terminalOf(terminals: ReadonlyMap<SeatName, AgentTerminal>, raw: string): AgentTerminal {
  const terminal = terminals.get(seatNamed(raw));
  if (terminal === undefined) {
    throw new Error(`messaging world: ${raw} was never spawned`);
  }
  return terminal;
}

async function bootFeatures(machine: Machine, clock: ManualClock): Promise<MemoryFeatures> {
  const features = createMemoryFeatures({
    clock,
    maxSeats: MAX_SEATS,
    outbox: machine.openOutbox(),
    messageTranscripts: machine.transcripts,
    ids: machine.ids,
    ...claimKeyBound(machine.maxClaimKeys),
  });
  await features.runDaemon(createDaemonServerMemory());
  return features;
}

async function spawnWithProgram(
  run: DaemonRun,
  raw: string,
  options: SeatOptions | undefined,
): Promise<AgentTerminal> {
  const { features, pasted, terminals, spawned } = run;
  const { spawned: launched, process } = await features.spawnSeat(raw, options);
  spawned.push({ raw, options });
  const terminal = runAgentTerminal(features, { seat: launched.seat, process }, pasted);
  terminals.set(launched.seat, terminal);
  return terminal;
}

/** Spawns again, one after another as they were first spawned, every seat an earlier daemon spawned. */
async function respawnSeats(spawned: readonly SpawnedSeat[], next: MessagingWorld): Promise<void> {
  for (const { raw, options } of spawned) {
    await next.seat(raw, options);
  }
}

async function startDaemon(machine: Machine, startMs: number): Promise<MessagingWorld> {
  const clock = createManualClock(startMs);
  const features = await bootFeatures(machine, clock);
  const run: DaemonRun = { features, pasted: [], terminals: new Map<SeatName, AgentTerminal>(), spawned: [] };
  return {
    features,
    messaging: features.messaging,
    clock,
    outbox: features.deliveries,
    transcripts: machine.transcripts,
    pasted: run.pasted,
    seat: (raw: string, options?: SeatOptions): Promise<AgentTerminal> => spawnWithProgram(run, raw, options),
    terminal: (raw: string): AgentTerminal => terminalOf(run.terminals, raw),
    typed: (raw: string): string => typedKeys(features, raw),
    pump: (): Promise<void> => features.messaging.pump(),
    pumpThrough: (): Promise<void> => features.drive(features.messaging.pump()),
    restart: async (options?: { readonly afterMs?: number }): Promise<MessagingWorld> => {
      const next = await startDaemon(machine, clock.now() + (options?.afterMs ?? 0));
      await respawnSeats(run.spawned, next);
      return next;
    },
  };
}

/** A send as a test writes it: the recipient by its raw name, and the host's unless it names a sender. */
type RawSend = Omit<SendMessageRequest, "recipient" | "sender"> & {
  readonly recipient: string;
  readonly sender?: string;
};

/** Longer than any wait of the daemon's own. */
export const AN_HOUR_MS = 3_600_000;
/** A text the closed loop pasted into a seat's terminal, recorded as the bytes landed. */
export interface PastedText {
  readonly seat: SeatName;
  readonly text: string;
}

/** The program in one seat's terminal, and the ways it can fail to answer the closed loop. */
export interface AgentTerminal extends AgentControls {
  readonly seat: SeatName;
  readonly pid: number;
}

export interface MessagingWorldOptions {
  /**
   * Opens the outbox on disk. The memory outbox hands back its one instance every time, SQLite a new
   * handle on the same database, which is what a restarted daemon gets. By default a memory outbox.
   */
  openOutbox?(): DeliveryRepository;
  /** How many transcript claim keys each daemon's messaging service caches. By default the root's bound. */
  readonly maxClaimKeys?: number;
}

export interface MessagingWorld {
  readonly features: MemoryFeatures;
  readonly messaging: MessagingService;
  readonly clock: ManualClock;
  /** The outbox on disk, as this daemon opened it. */
  readonly outbox: DeliveryRepository;
  /** The transcript files the seats' agents write. */
  readonly transcripts: TranscriptEdgeMemory;
  /** Every text pasted into any seat's terminal under this daemon, in the order the bytes landed. */
  readonly pasted: readonly PastedText[];
  /** Spawns the seat through the real seat service, with an agent program in its terminal. */
  seat(raw: string, options?: SeatOptions): Promise<AgentTerminal>;
  /** The agent program in the seat's terminal. */
  terminal(raw: string): AgentTerminal;
  /**
   * Every key callers typed into the seat's terminal under this daemon, as the one stream of text the
   * program read, wherever the writes split it, the screen's replies to the terminal left out.
   */
  typed(raw: string): string;
  /** One pump cycle, the clock standing still: it settles as far as the seats answer without a wait. */
  pump(): Promise<void>;
  /** One pump cycle run to its end, the clock turning as the closed loop's waits need. */
  pumpThrough(): Promise<void>;
  /**
   * The daemon that starts `afterMs` after this one stops, on the same machine: the same outbox,
   * transcript files and randomness, with every seat this daemon spawned spawned again. This daemon's
   * clock stands still from here, as a stopped daemon's does, so nothing it had begun goes on.
   */
  restart(options?: { readonly afterMs?: number }): Promise<MessagingWorld>;
}

/** A daemon booted to ready over a machine of its own, with `seats` spawned as claude seats. */
export async function createMessagingWorld(
  seats: readonly string[],
  options?: MessagingWorldOptions,
): Promise<MessagingWorld> {
  const outbox = createDeliveryRepositoryMemory();
  const machine: Machine = {
    openOutbox: options?.openOutbox ?? ((): DeliveryRepository => outbox),
    transcripts: createTranscriptEdgeMemory(),
    ids: createCountingIdSource(),
    maxClaimKeys: options?.maxClaimKeys,
  };
  const world = await startDaemon(machine, START_MS);
  for (const raw of seats) {
    await world.seat(raw);
  }
  return world;
}

/** The receipt of a send the service accepted. */
export function accepted(service: MessagingService, request: RawSend): SendReceipt {
  const sent = service.sendMessage({ sender: "host", ...request, recipient: seatNamed(request.recipient) });
  if (!sent.ok) {
    throw new Error(`send refused: ${sent.error.kind}`);
  }
  return sent.value;
}

/** What a pump cycle rejected with, as the messages of the failures it reported; empty when it resolved. */
export async function cycleFailures(cycle: Promise<void>): Promise<string[]> {
  const outcome = await cycle.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (outcome === undefined) {
    return [];
  }
  if (!(outcome instanceof AggregateError)) {
    throw outcome;
  }
  return outcome.errors.map((error: Error) => error.message);
}

/** Lets every promise already able to run do so, the clock standing still. */
export function settle(): Promise<void> {
  return settleTurns(SETTLE_TURNS);
}
