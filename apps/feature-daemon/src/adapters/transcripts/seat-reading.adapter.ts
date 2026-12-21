import { statSync } from "node:fs";
import type { SessionBindingRepository } from "#features/sessions/session-binding.repository.ts";
import type { ActivityRecord } from "#kernel/activity-record.ts";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessObservation, ProcessObserver, ProcessOwner } from "./process-observation.types.ts";
import type { SeatTable, TranscriptAsk, TranscriptEvidence } from "./seat-reader.types.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { readTranscriptActivity } from "./transcript-activity.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";
import type { TranscriptAdapterDeps } from "./transcript-seats.types.ts";
import { readTranscriptModelOutput } from "./transcript-tools.adapter.ts";

/*
 * The reads the seat reader makes for the daemon (seat-reader-child.adapter.ts): a seat's processes, through the
 * observer the reader's composition built for its platform, and what its transcript says, found by a transcript lookup of the reader's own over the seat table the
 * daemon sends. Every one of them may wait on a file the seat controls, which is why they run in the reader and
 * never on the daemon's main loop.
 */

/** How many transcript tails are remembered by the file's identity, so an unchanged file is not read again. */
const MAX_REMEMBERED_TAILS = 256;

const EMPTY_TABLE: SeatTable = { seats: {}, seatProcesses: [], layouts: {} };

/** What a transcript read remembers: the file it read, as it stood, and what it found there. */
interface RememberedTail<Value> {
  readonly stamp: string;
  readonly value: Value;
}

/** The file's identity and its size and modification, which change whenever its harness appends to it. */
function stampOf(path: string): string | undefined {
  try {
    const record = statSync(path, { bigint: true });
    return `${record.dev}:${record.ino}:${record.size}:${record.mtimeNs}`;
  } catch (error) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Reads the file again only when it changed since the last read under the same key. */
function rememberedRead<Value>(
  memory: Map<string, RememberedTail<Value>>,
  file: { readonly key: string; readonly path: string },
  read: () => Value,
): Value {
  const stamp = stampOf(file.path);
  const known = memory.get(file.key);
  if (stamp !== undefined && known?.stamp === stamp) {
    return known.value;
  }
  const value = read();
  if (stamp !== undefined) {
    if (memory.size >= MAX_REMEMBERED_TAILS && !memory.has(file.key)) {
      memory.clear();
    }
    memory.set(file.key, { stamp, value });
  }
  return value;
}

function ownEntry<Value>(record: Readonly<Record<string, Value>>, key: string): Value | undefined {
  if (Object.hasOwn(record, key)) {
    return record[key];
  }
  return undefined;
}

/** The table's bindings, which the reader only reads: binding a session is a verb, answered by the daemon. */
function bindingsOf(table: () => SeatTable): SessionBindingRepository {
  const refuse = (): never => {
    throw new Error("the seat reader does not change session bindings");
  };
  return {
    get: (seat: SeatName) => ownEntry(table().seats, seat)?.binding,
    put: refuse,
    remove: refuse,
    transaction: refuse,
  };
}

/** What the reader is told once, at its start. */
interface SeatReadingSettings {
  readonly homeDir: string;
  /** How the seat's processes are read: the host's own, as the reader's composition built it. */
  readonly observer: ProcessObserver;
  /** Told the session a seat's process runs whenever the reader's lookup finds one, for the daemon to record. */
  recordRunningSession(
    seat: SeatName,
    sessionId: string,
    process: { readonly pid: number; readonly startedAtMs: number },
  ): void;
}

/** The reads one reader makes, over the latest seat table it was sent. */
interface SeatReadingWork {
  takeTable(table: SeatTable): void;
  processes(owner: ProcessOwner, isFresh: boolean): ProcessObservation;
  transcript(seat: SeatName, ask: TranscriptAsk): TranscriptEvidence;
}

/** What a transcript read remembers, by file and rules, so an unchanged file is not read again. */
interface TranscriptMemory {
  readonly turns: Map<string, RememberedTail<ActivityRecord | undefined>>;
  readonly replies: Map<string, RememberedTail<string | undefined>>;
  readonly models: Map<string, RememberedTail<TranscriptModelOutput | undefined>>;
}

/** The transcript's newest assistant text, its newest lifecycle record and its model's output, each as asked. */
function readLocated(
  transcripts: ReturnType<typeof createTranscriptAdapter>,
  memory: TranscriptMemory,
  options: { readonly path: string; readonly ask: TranscriptAsk },
): Omit<TranscriptEvidence, "program"> {
  const { path, ask } = options;
  let turn: ActivityRecord | undefined;
  if (ask.turn !== undefined) {
    const rules = ask.turn;
    turn = rememberedRead(memory.turns, { key: JSON.stringify([path, rules]), path }, () =>
      readTranscriptActivity(path, rules),
    );
  }
  let assistant: string | undefined;
  if (ask.hasAssistant) {
    assistant = rememberedRead(memory.replies, { key: path, path }, () =>
      transcripts.readLatestAssistantText(path),
    );
  }
  let model: TranscriptModelOutput | undefined;
  if (ask.tools !== undefined) {
    const rules = ask.tools;
    // The file's stamp holds its modification time, so a remembered read never answers an older `grewAt`.
    model = rememberedRead(memory.models, { key: JSON.stringify([path, rules]), path }, () =>
      readTranscriptModelOutput(path, rules),
    );
  }
  return { turn, assistant, model };
}

function createSeatReadingWork(settings: SeatReadingSettings): SeatReadingWork {
  let table = EMPTY_TABLE;
  const current = (): SeatTable => table;
  const { observer } = settings;
  const deps: TranscriptAdapterDeps = {
    processObserver: observer,
    sessionBindings: bindingsOf(current),
    homeDir: settings.homeDir,
    getDeclaration: (seat: SeatName) => ownEntry(current().seats, seat)?.declaration,
    layoutOf: (provider: string) => ownEntry(current().layouts, provider) ?? undefined,
    getLaunchEnv: (seat: SeatName) => ownEntry(current().seats, seat)?.launchEnv,
    getProcess: (seat: SeatName) => ownEntry(current().seats, seat)?.process,
    listSeatProcesses: () => current().seatProcesses,
    recordRunningSession: settings.recordRunningSession,
  };
  const transcripts = createTranscriptAdapter(deps);
  const memory: TranscriptMemory = { turns: new Map(), replies: new Map(), models: new Map() };
  return {
    takeTable: (next: SeatTable): void => {
      table = next;
    },
    processes: (owner: ProcessOwner, isFresh: boolean): ProcessObservation =>
      observer.observe(owner, { isFresh }),
    transcript: (seat: SeatName, ask: TranscriptAsk): TranscriptEvidence => {
      let program: ActivityRecord | undefined;
      if (ask.record !== undefined) {
        program = transcripts.readProcessActivity(seat, ask.record);
      }
      let path: string | undefined;
      if (ask.turn !== undefined || ask.hasAssistant || ask.tools !== undefined) {
        path = transcripts.locate(seat)?.path;
      }
      if (path === undefined) {
        return { turn: undefined, program, assistant: undefined };
      }
      return { ...readLocated(transcripts, memory, { path, ask }), program };
    },
  };
}

export { createSeatReadingWork, type SeatReadingWork };
