import type { PathLease } from "@seatd/host/path-lease.port";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { DEFAULT_QUIET_FLUSH_MS } from "@seatd/protocol/pipe-line-framer";
import type {
  PipeCatalogFrameBody,
  PipeProcessWindow,
  PipeStreamV2Body,
} from "@seatd/protocol/pipe-stream.types";
import { factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-facts";
import { messageOf } from "@seatd/protocol/thrown-error";
import { writePrivateJsonAtomic, writingFor } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { JournalRetention } from "../adapters/host-files/pipe-journal-retention.adapter.ts";
import { openPipeJournalFiles } from "../adapters/host-files/pipe-journal-store.adapter.ts";
import { openPipeStreamV2Socket } from "../adapters/host-files/pipe-stream-socket.adapter.ts";
import type { PipeReader } from "../drivers/pipe-adapter.port.ts";
import type { PipeObservation } from "../pipe/pipe-observation.adapter.ts";
import type { PipeTerminal } from "../pipe/pipe-options.policy.ts";
import type { PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { AdapterReader } from "./pipe-adapter-reader.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";
import { lastSweep } from "./pipe-last-sweep.service.ts";
import type { SeatlessStart } from "./pipe-seatless-start.policy.ts";
import { StreamV2ManagedActions } from "./pipe-stream-actions.service.ts";
import { type StreamRun, startStreamChild } from "./pipe-stream-child.adapter.ts";
import { followUsage } from "./pipe-usage.service.ts";

/*
 * Orchestrates one Pipe Stream v2 session: durable file journal + live Unix socket + managed action ledger +
 * a single child capture that also feeds Pipe Events v1 (`--events`) when requested.
 */

interface ChildOptions {
  readonly signals: PipeRunDeps["signals"];
  readonly events?: PipeObservation | undefined;
  readonly processes?: PipeRunDeps["processes"];
  /** The host's events, being opened. The session closes them. */
  readonly processEvents?: Promise<ProcessEvents | undefined> | undefined;
  readonly timer: PipeTimer;
  readonly parentPid?: number | null;
  readonly isDriven?: boolean;
  readonly hasTranslator?: boolean;
  readonly isManaged?: boolean;
  readonly isScoped?: boolean;
  /** The terminal the launcher holds for each program of this launch, when it asked for one (`--tty`). */
  readonly terminal?: PipeTerminal | undefined;
  /** How the windows of each program of this launch are shown, when it asked for them (`--window`). */
  readonly window?: PipeProcessWindow | undefined;
  /** Set for a program its starter runs for itself. It has a journal, and no socket anybody could reach it through. */
  readonly seatless?: SeatlessStart | undefined;
  callerInput?(): AsyncIterable<Uint8Array>;
}

interface PipeStreamV2Options extends ChildOptions {
  readonly directory: string;
  /** Whose folder the directory is in (`JournalRetention`). */
  readonly folder: "sources" | "managed" | "asked";
  /** Whether the starter named that folder (`--journals`), and it is not the launcher's own. */
  readonly isFolderNamed?: boolean;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly pathLease: PathLease;
  readonly source?: string;
  readonly parentSource?: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly catalog: PipeCatalogFrameBody;
  /** The adapter that reads the program, where that is all it does. */
  readonly reader?: { readonly catalog: AdapterCatalog; readonly reader: PipeReader } | undefined;
  /** The bytes all journals beside this one may hold, as the user set it. */
  readonly journalBytes?: string | undefined;
  onUnhealthy?(reason: string): void;
  err(line: string): void;
}

interface PipeStreamV2Session {
  readonly journal: PipeJournal;
  readonly actions: StreamV2ManagedActions;
  readonly start: PipeRunDeps["start"];
  publish(body: PipeStreamV2Body, options?: { readonly child?: number }): boolean;
  publishAdapterFacts(facts: readonly AdapterFact[], options?: { readonly child?: number }): boolean;
  drain(): Promise<void>;
  close(exitCode: number | undefined): Promise<void>;
}

const SWEEP_DELAY_MS = 5000;
/** What a folder its starter named may hold: the last launches of its workflows, few enough to look through at once. */
const NAMED_FOLDER_JOURNALS = 2000;

function publishers(
  journal: PipeJournal,
  options: PipeStreamV2Options,
): Pick<PipeStreamV2Session, "publish" | "publishAdapterFacts"> {
  function publish(body: PipeStreamV2Body, meta?: { readonly child?: number }): boolean {
    return journal.append(body, { ...meta, at: options.timer.now() }).ok;
  }
  return {
    publish,
    publishAdapterFacts(facts: readonly AdapterFact[], meta?: { readonly child?: number }): boolean {
      const { catalogRev } = journal.identity();
      return facts.every((fact) => publish(factBodyFromAdapterFact(fact, catalogRev), meta));
    },
  };
}

interface Resources {
  opened: ReturnType<typeof openPipeJournalFiles>;
  socketServer: ReturnType<typeof openPipeStreamV2Socket> | undefined;
  managedActions: StreamV2ManagedActions;
  release(): void;
}
function openResources(options: PipeStreamV2Options, retention: JournalRetention): Resources {
  const opened = openPipeJournalFiles({
    directory: options.directory,
    // A workflow acts on what is recorded, so it stops where the record does. Any other program outlives its record.
    isRequired: options.isManaged === true,
    keptBytes: (isAfterLoss: boolean): Promise<number> => retention.sweep(isAfterLoss),
    ...(options.source !== undefined && { source: options.source }),
    ...(options.seat !== undefined && { seat: options.seat }),
    ...(options.episode !== undefined && { episode: options.episode }),
    now: (): number => options.timer.now(),
    ...(options.onUnhealthy !== undefined && { onUnhealthy: options.onUnhealthy }),
  });
  const lease = options.pathLease.begin(`${options.directory}/capture`);
  if (!lease.ok) {
    opened.close();
    throw new Error(lease.error.detail);
  }
  let socketServer: ReturnType<typeof openPipeStreamV2Socket> | undefined;
  let managedActions: StreamV2ManagedActions;
  try {
    if (options.parentPid !== undefined && options.parentPid !== null) {
      writePrivateJsonAtomic(
        `${options.directory}/launcher.pid`,
        options.parentPid,
        writingFor(options.isManaged === true),
      );
    }
    const { source } = opened.journal.identity();
    opened.journal.updateIdentity({
      episode: options.episode ?? source,
      ...(options.parentSource !== undefined && { parentSource: options.parentSource }),
    });
    if (options.seatless === undefined) {
      socketServer = openPipeStreamV2Socket({ directory: options.directory, journal: opened.journal });
    }
    managedActions = new StreamV2ManagedActions({
      ...options,
      journal: opened.journal,
      now: (): number => options.timer.now(),
    });
  } catch (error: unknown) {
    socketServer?.close();
    lease.value.release();
    opened.close();
    throw error;
  }
  const first = opened.journal.append(options.catalog, {
    child: 0,
    at: options.timer.now(),
  });
  if (!first.ok) {
    socketServer?.close();
    lease.value.release();
    opened.close();
    throw new Error(first.reason);
  }
  return { opened, socketServer, managedActions, release: (): void => lease.value.release() };
}
/** Ends the session once: what the child still says is read, the journal is sealed, and the readers get its last line. */
async function closeResources(
  { opened, socketServer, managedActions, release }: Resources,
  options: PipeStreamV2Options,
  exitCode: number | undefined,
): Promise<void> {
  try {
    managedActions.close();
    if (exitCode !== undefined) {
      const result = opened.journal.seal(exitCode, { at: options.timer.now() });
      if (!result.ok) {
        throw new Error(result.reason);
      }
    }
  } finally {
    socketServer?.close();
    await socketServer?.drained;
    opened.close();
    release();
  }
}

type StreamChildren = Pick<PipeStreamV2Session, "start" | "drain">;

/** Starts the program's children. A launch without its journal loses the recording and actions, not the live events. */
function streamChildren(
  options: ChildOptions,
  recorded?: { readonly journal: PipeJournal; readonly actions: StreamV2ManagedActions | undefined },
  reader?: AdapterReader,
): StreamChildren {
  const run: StreamRun = {
    events: options.events,
    reader,
    signals: options.signals,
    processes: options.processes,
    processEvents: options.processEvents,
    pending: new Set(),
    isReadToEnd: options.seatless?.isReadToEnd === true,
    timer: options.timer,
    quietFlushMs: DEFAULT_QUIET_FLUSH_MS,
    parentPid: options.parentPid ?? null,
    generation: 0,
  };
  const session = {
    run,
    journal: recorded?.journal,
    actions: recorded?.actions,
    callerInput: options.callerInput,
    isDriven: options.isDriven === true || options.hasTranslator === true,
    isManaged: options.isManaged === true,
    terminal: options.terminal,
    window: options.window,
    seatless: options.seatless,
  };
  return {
    start: (argv: readonly string[], startOptions: Parameters<PipeRunDeps["start"]>[1]): PipeChild =>
      startStreamChild(session, { argv, options: startOptions }),
    async drain(): Promise<void> {
      await Promise.all([...run.pending].map((capture) => capture.finish()));
    },
  };
}

/** Opens a durable v2 stream session (journal directory + identity receipt + live stream & action sockets). */
function openPipeStreamV2(options: PipeStreamV2Options): PipeStreamV2Session {
  const retention = new JournalRetention({
    directory: options.directory,
    folder: options.folder,
    lease: options.pathLease,
    budget: options.journalBytes,
    ...(options.isFolderNamed === true && { most: NAMED_FOLDER_JOURNALS }),
    now: (): number => options.timer.now(),
  });
  const resources = openResources(options, retention);
  const { opened, managedActions } = resources;
  const sweepFailed = (error: unknown): void => {
    options.err(`seatd-pipe: old journals could not be removed: ${messageOf(error)}`);
  };
  // After the program is up: it does not wait for old journals to go.
  const stopSweep = options.timer.after(SWEEP_DELAY_MS, () => {
    retention.sweep().catch(sweepFailed);
  });
  const published = publishers(opened.journal, options);
  let reader: AdapterReader | undefined;
  if (options.reader !== undefined) {
    const { catalog, reader: programs } = options.reader;
    reader = new AdapterReader(programs, { ...options, ...published });
    followUsage(
      { catalog, journal: opened.journal },
      { directory: options.directory, writing: writingFor(options.isManaged === true) },
      options.err,
    );
  }
  let actions: StreamV2ManagedActions | undefined = managedActions;
  if (options.seatless !== undefined) {
    actions = undefined;
  }
  const { start, drain } = streamChildren(options, { journal: opened.journal, actions }, reader);
  let isClosed = false;

  return {
    journal: opened.journal,
    actions: managedActions,
    ...published,
    start,
    drain,
    async close(exitCode: number | undefined): Promise<void> {
      if (isClosed) {
        return;
      }
      isClosed = true;
      stopSweep();
      try {
        await drain();
        reader?.close();
        (await options.processEvents)?.close();
      } finally {
        try {
          await closeResources(resources, options, exitCode);
        } finally {
          await lastSweep(() => retention.sweep(), options).catch(sweepFailed);
        }
      }
    },
  };
}

export type { PipeStreamV2Options, PipeStreamV2Session };
export { openPipeStreamV2, streamChildren };
