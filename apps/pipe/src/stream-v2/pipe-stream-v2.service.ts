import type { PathLease } from "@seatd/host/path-lease.port";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { DEFAULT_QUIET_FLUSH_MS } from "@seatd/protocol/pipe-line-framer";
import { adapterFactFromFrame, factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2";
import type { PipeCatalogFrameBody, PipeStreamV2Body } from "@seatd/protocol/pipe-stream-v2.types";
import { writePrivateJsonAtomic } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { openPipeJournalFiles } from "../adapters/host-files/pipe-journal-files.adapter.ts";
import { openPipeStreamV2Socket } from "../adapters/host-files/pipe-stream-v2-socket.adapter.ts";
import type { PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";
import { startObservedV2Child } from "./pipe-stream-child.adapter.ts";
import { StreamV2ManagedActions } from "./pipe-stream-v2-actions.service.ts";
import type { StreamV2CaptureRun } from "./pipe-stream-v2-capture.adapter.ts";

/*
 * Orchestrates one Pipe Stream v2 session: durable file journal + live Unix socket + managed action ledger +
 * lossless per-descriptor child capture. Leaves Pipe Events v1 (`--events`) untouched and keeps the journal
 * directory discoverable on disk after the launcher exits.
 */

interface PipeStreamV2Options {
  readonly directory: string;
  readonly signals: PipeRunDeps["signals"];
  readonly processes?: PipeRunDeps["processes"];
  readonly timer: PipeTimer;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly pathLease: PathLease;
  readonly source?: string;
  readonly parentSource?: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly quietFlushMs?: number;
  readonly isDriven?: boolean;
  readonly hasTranslator?: boolean;
  readonly isManaged?: boolean;
  readonly launchKey?: string;
  readonly session?: string;
  readonly catalog?: PipeCatalogFrameBody;
  readonly parentPid?: number | null;
  readonly meter?: { recordTurnEntry(fact: AdapterFact): unknown };
  callerInput?(): AsyncIterable<Uint8Array>;
  onUnhealthy?(reason: string): void;
}

interface PipeStreamV2Session {
  readonly journal: PipeJournal;
  readonly socketPath: string;
  readonly actions: StreamV2ManagedActions;
  readonly start: PipeRunDeps["start"];
  canAdmitInput(): boolean;
  publish(body: PipeStreamV2Body, options?: { readonly child?: number }): boolean;
  publishAdapterFacts(facts: readonly AdapterFact[], options?: { readonly child?: number }): boolean;
  drain(): Promise<void>;
  close(exitCode: number | undefined): Promise<void>;
}

const DEFAULT_RAW_CATALOG: PipeCatalogFrameBody = {
  kind: "catalog",
  catalogRev: 1,
  adapter: "raw",
  facts: {},
  actions: { input: { type: "object", required: ["text"] }, interrupt: { type: "object" } },
  interfaces: ["process@1"],
};

function publishers(
  journal: PipeJournal,
  options: PipeStreamV2Options,
): Pick<PipeStreamV2Session, "publish" | "publishAdapterFacts"> {
  function publish(body: PipeStreamV2Body, meta?: { readonly child?: number }): boolean {
    const result = journal.append(body, { ...meta, at: options.timer.now() });
    if (result.ok && result.frame.kind === "fact") {
      options.meter?.recordTurnEntry(adapterFactFromFrame(result.frame));
    }
    return result.ok;
  }
  return {
    publish,
    publishAdapterFacts(facts: readonly AdapterFact[], meta?: { readonly child?: number }): boolean {
      const { catalogRev } = journal.identity();
      return facts.every((fact) => publish(factBodyFromAdapterFact(fact, catalogRev), meta));
    },
  };
}

/** Opens a durable v2 stream session (journal directory + identity receipt + live stream & action sockets). */
interface Resources {
  opened: ReturnType<typeof openPipeJournalFiles>;
  socketServer: ReturnType<typeof openPipeStreamV2Socket>;
  managedActions: StreamV2ManagedActions;
  release(): void;
}
function openResources(options: PipeStreamV2Options): Resources {
  const opened = openPipeJournalFiles({
    directory: options.directory,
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
      writePrivateJsonAtomic(`${options.directory}/launcher.pid`, options.parentPid);
    }
    const { source } = opened.journal.identity();
    opened.journal.updateIdentity({
      episode: options.episode ?? source,
      ...(options.parentSource !== undefined && { parentSource: options.parentSource }),
    });
    socketServer = openPipeStreamV2Socket({ directory: options.directory, journal: opened.journal });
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
  const first = opened.journal.append(options.catalog ?? DEFAULT_RAW_CATALOG, {
    child: 0,
    at: options.timer.now(),
  });
  if (!first.ok) {
    socketServer.close();
    lease.value.release();
    opened.close();
    throw new Error(first.reason);
  }
  return { opened, socketServer, managedActions, release: (): void => lease.value.release() };
}
function openPipeStreamV2(options: PipeStreamV2Options): PipeStreamV2Session {
  const { opened, socketServer, managedActions, release } = openResources(options);
  const run: StreamV2CaptureRun = {
    journal: opened.journal,
    signals: options.signals,
    processes: options.processes,
    pending: new Set(),
    timer: options.timer,
    quietFlushMs: options.quietFlushMs ?? DEFAULT_QUIET_FLUSH_MS,
    parentPid: options.parentPid ?? null,
    generation: 0,
  };
  let isClosed = false;
  const drain = async (): Promise<void> => {
    await Promise.all([...run.pending].map((capture) => capture.finish()));
  };

  return {
    journal: opened.journal,
    socketPath: socketServer.socketPath,
    actions: managedActions,
    canAdmitInput: (): boolean => opened.journal.canAdmitInput(),
    ...publishers(opened.journal, options),
    start: (argv: readonly string[], startOptions: Parameters<PipeRunDeps["start"]>[1]): PipeChild =>
      startObservedV2Child(
        {
          run,
          actions: managedActions,
          callerInput: options.callerInput,
          isDriven: options.isDriven === true || options.hasTranslator === true,
          isManaged: options.isManaged === true,
        },
        { argv, options: startOptions },
      ),
    drain,
    async close(exitCode: number | undefined): Promise<void> {
      if (isClosed) {
        return;
      }
      isClosed = true;
      try {
        await drain();
        managedActions.close();
        if (exitCode !== undefined) {
          const result = opened.journal.seal(exitCode, { at: options.timer.now() });
          if (!result.ok) {
            throw new Error(result.reason);
          }
        }
      } finally {
        socketServer.close();
        await socketServer.drained;
        opened.close();
        release();
      }
    },
  };
}

export type { PipeStreamV2Options, PipeStreamV2Session };
export { DEFAULT_RAW_CATALOG, openPipeStreamV2 };
