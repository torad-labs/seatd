import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { SendReceipt } from "#features/messaging/delivery.types.ts";
import type { MessagingService, SendMessageRequest } from "#features/messaging/messaging.service.ts";
import {
  createTranscriptEdgeMemory,
  type TranscriptEdgeMemory,
} from "#features/messaging/messaging-edges.memory.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type AgentControls, runAgentProgram } from "./_messaging-agent.ts";
import { createCountingIds } from "./_messaging-ids.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

/*
 * The messaging service as the daemon runs it: the memory world's real seat, screen and submit
 * services, wired to messaging as the root wires them, with the daemon booted to ready. A paste is
 * the real closed loop typing into a seat's terminal, and an agent program at the PTY edge answers
 * it the way a coding agent's TUI does (`_messaging-agent.ts`). The faults a test asks for are that
 * program's, or the disk's (the outbox and the transcript files), the screen library's, or the PTY's.
 */

/** More seats than any messaging test spawns. */
const MAX_SEATS = 64;
/** When the first daemon starts, on the wall clock, unless a test says otherwise. */
const DEFAULT_START_MS = 1000;
/** How many turns `settle` lets the promises able to run take. */
const SETTLE_TURNS = 200;

const decoder = new TextDecoder();

/** A seat the daemon spawned, as it was asked for, so a restarted daemon spawns it again. */
interface SpawnedSeat {
  readonly raw: string;
  readonly provider: string | undefined;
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

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function claimKeyBound(maxClaimKeys: number | undefined): { readonly maxClaimKeys?: number } {
  if (maxClaimKeys === undefined) {
    return {};
  }
  return { maxClaimKeys };
}

function providerOption(provider: string | undefined): { readonly provider?: string } {
  if (provider === undefined) {
    return {};
  }
  return { provider };
}

/** The program in the seat's terminal, which draws into the seat's process and reads what is written to it. */
function runAgentTerminal(
  features: MemoryFeatures,
  seat: SeatName,
  pid: number,
  pasted: PastedText[],
): AgentTerminal {
  const process = features.launcher.processes.find((started) => started.pid === pid);
  if (process === undefined) {
    throw new Error(`messaging world: no process ${pid} for ${seat}`);
  }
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

function concatenated(chunks: readonly Uint8Array[]): Uint8Array {
  const stream = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    stream.set(chunk, at);
    at += chunk.length;
  }
  return stream;
}

function typedKeys(features: MemoryFeatures, raw: string): string {
  const process = features.processOf(seatName(raw));
  const replies = new Set(process.replies);
  return decoder.decode(concatenated(process.written.filter((chunk) => !replies.has(chunk))));
}

function terminalOf(terminals: ReadonlyMap<SeatName, AgentTerminal>, raw: string): AgentTerminal {
  const terminal = terminals.get(seatName(raw));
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
  provider: string | undefined,
): Promise<AgentTerminal> {
  const { features, pasted, terminals, spawned } = run;
  const { spawned: launched } = await features.spawnSeat(raw, providerOption(provider));
  spawned.push({ raw, provider });
  const terminal = runAgentTerminal(features, launched.seat, launched.pid, pasted);
  terminals.set(launched.seat, terminal);
  return terminal;
}

/** Spawns again, one after another as they were first spawned, every seat an earlier daemon spawned. */
async function respawnSeats(spawned: readonly SpawnedSeat[], next: MessagingWorld): Promise<void> {
  for (const { raw, provider } of spawned) {
    await next.seat(raw, providerOption(provider));
  }
}

async function startDaemon(machine: Machine, startMs: number): Promise<MessagingWorld> {
  const clock = createManualClock({ startMs });
  const features = await bootFeatures(machine, clock);
  const run: DaemonRun = { features, pasted: [], terminals: new Map<SeatName, AgentTerminal>(), spawned: [] };
  return {
    features,
    messaging: features.messaging,
    clock,
    outbox: features.deliveries,
    transcripts: machine.transcripts,
    pasted: run.pasted,
    seat: (raw: string, options?: { readonly provider?: string }): Promise<AgentTerminal> =>
      spawnWithProgram(run, raw, options?.provider),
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

export function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`messaging world: ${raw} is not a canonical seat name`);
  }
  return parsed.value;
}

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
  /** When the daemon starts, on the wall clock. */
  readonly startMs?: number;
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
  seat(raw: string, options?: { readonly provider?: string }): Promise<AgentTerminal>;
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
    ids: createCountingIds(),
    maxClaimKeys: options?.maxClaimKeys,
  };
  const world = await startDaemon(machine, options?.startMs ?? DEFAULT_START_MS);
  for (const raw of seats) {
    await world.seat(raw);
  }
  return world;
}

/** The message id of a send the service accepted. */
export function accepted(service: MessagingService, request: SendMessageRequest): SendReceipt {
  const sent = service.sendMessage(request);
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
  return outcome.errors.map(messageOf);
}

/** Lets every promise already able to run do so, the clock standing still. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}
