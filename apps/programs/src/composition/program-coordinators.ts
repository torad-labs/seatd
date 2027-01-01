import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Taps } from "../adapters/sqlite/taps.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { withDaemon } from "../run/daemon-connection.adapter.ts";
import { programWakes } from "../run/program-wakes.service.ts";
import { Attachments } from "./attachments.ts";
import { BatchRunner } from "./batch-runner.ts";
import { causalInspection } from "./causal-inspection.ts";
import { type Command, runOrdinary } from "./program-router.ts";
import { runCoordinator } from "./run-coordinator.ts";
import { SpawnedLoops } from "./spawned-loops.ts";
import {
  bindCommandSignals,
  createSideCommand,
  flushCommandProjection,
  startCoordinatorTapProjection,
  type TapProjection,
} from "./tap-projection.ts";

type Journal = ReactionStore;
const HELD_SWEEP_MS = 30_000;

async function inspect(id: string, store: WorkflowStore, { root }: { root: string }): Promise<unknown> {
  const inspection = causalInspection(store, id);
  if (inspection !== null) {
    return inspection;
  }
  return await withDaemon(root, async (client) => {
    const status = await client.status(id);
    if (!status.ok) {
      throw new Error(status.error.reason);
    }
    return { ...status.value, id, kind: "terminal", seatKind: status.value.kind };
  });
}

/** A run that has not started says in its inspection what failed cleanups hold in its way. */
function withWaiting(inspection: unknown, waitingOn: readonly unknown[]): unknown {
  if (waitingOn.length === 0 || typeof inspection !== "object" || inspection === null) {
    return inspection;
  }
  return { ...inspection, waitingOn };
}

function priorCallback(journal: Journal, command: Command): unknown {
  if (command.awakeable) {
    const { callbackToken, awakeableId, payload } = command.awakeable;
    const prior = journal.priorWake(command.id, callbackToken ?? awakeableId, payload);
    if (prior) {
      return { cut: prior };
    }
  }
  return null;
}

function observationResult(journal: Journal, command: Command, result: unknown): unknown {
  if (command.observation) {
    const { proofRevision } = journal.cursors(command.id);
    if (proofRevision) {
      return { ...journal.read(command.id), proofRevision };
    }
  }
  return result;
}

function dispatcher(
  store: WorkflowStore,
  root: string,
  {
    journal,
    children,
    groups,
    managed,
    projection,
    changed,
  }: {
    journal: Journal;
    children: Attachments;
    groups: BatchRunner;
    managed: ReturnType<typeof runCoordinator>;
    projection: TapProjection;
    changed(run: string): void;
  },
): (command: Command) => Promise<unknown> {
  async function dispatch(command: Command): Promise<unknown> {
    if (command.action === "inspect") {
      const batch = groups.submit({ action: "show", id: command.id });
      if (batch !== undefined) {
        return await batch;
      }
      return withWaiting(await inspect(command.id, store, { root }), managed.standsBehind(command.id));
    }
    bindCommandSignals(projection, command);
    const prior = priorCallback(journal, command);
    if (prior !== null) {
      return prior;
    }
    const handled = children.guard(command) ?? groups.submit(command);
    if (handled !== undefined) {
      const reply = await handled;
      await flushCommandProjection(projection, command.action);
      return reply;
    }
    if (command.projection) {
      return journal.project(command.id, command.projection.consumer, command.projection.through);
    }
    if (command.action === "cursors") {
      return journal.cursors(command.id);
    }
    const result = (await managed.submit(command)) ?? (await runOrdinary(store, journal, changed, command));
    await flushCommandProjection(projection, command.action);
    return observationResult(journal, command, result);
  }
  return dispatch;
}

interface StartedCoordinators {
  readonly lifetimeSignal: AbortSignal;
  readonly taps: Taps;
  readonly children: Attachments;
  dispatch(command: Command): Promise<unknown>;
  sideCommand(payload: JsonObject, actor: string): unknown;
}

interface CoordinatorStartOptions {
  readonly journal: Journal;
  readonly resources: DisposableStack;
  failed(error: unknown): void;
}

function routeWake(
  run: string,
  targets: {
    readonly groups: BatchRunner;
    readonly children: Attachments | undefined;
    readonly managed: ReturnType<typeof runCoordinator>;
  },
): void {
  if (run.startsWith("batch:")) {
    targets.groups.wakeSlot(run);
    return;
  }
  if (run.startsWith("child:")) {
    targets.children?.wakeChild(run);
    return;
  }
  targets.managed.wake(run);
}

type SubprogramBridge = Parameters<ReturnType<typeof runCoordinator>["bindSubprograms"]>[0];

function lazySubprogramBridge(getLoops: () => SpawnedLoops | undefined): SubprogramBridge {
  return {
    executeAction: (...args): ReturnType<SubprogramBridge["executeAction"]> => {
      const current = getLoops();
      if (!current) {
        throw new Error("Subprogram coordinator is unavailable");
      }
      return current.executeAction(...args);
    },
    lookupReceipt: (...args): ReturnType<SubprogramBridge["lookupReceipt"]> =>
      getLoops()?.lookupReceipt(...args),
    closeChildrenOf: async (...args): Promise<void> => {
      await getLoops()?.closeChildrenOf(...args);
    },
    onRunChanged: (runId: string): void => getLoops()?.onRunChanged(runId),
  };
}

/** What a settled run's tools still hold comes free once the daemon has seen them end, whoever asks or not. */
function sweepHeld(
  sweep: () => Promise<void>,
  lifetime: AbortSignal,
  failed: (error: unknown) => void,
): void {
  const timer = setInterval(() => {
    sweep().catch((error: unknown) => {
      if (!lifetime.aborted) {
        failed(error);
      }
    });
  }, HELD_SWEEP_MS);
  timer.unref();
  lifetime.addEventListener("abort", () => clearInterval(timer));
}

function startProgramCoordinators(
  store: WorkflowStore,
  root: string,
  options: CoordinatorStartOptions,
): StartedCoordinators {
  let wakeRun: ((id: string) => void) | undefined;
  let loops: SpawnedLoops | undefined;
  let childrenRef: Attachments | undefined;
  const tapBundle = startCoordinatorTapProjection(store, options.journal);
  const notify = programWakes(options.journal, options.failed, {
    resources: options.resources,
    onReady: (run: string): void => wakeRun?.(run),
  });
  const changed = (id: string): void => {
    tapBundle.onRunChanged(id);
    notify(id);
    loops?.onRunChanged(id);
    if (id.startsWith("child:")) {
      childrenRef?.onChildChanged(id);
    }
  };
  const lifetime = new AbortController();
  options.resources.defer(() => lifetime.abort());
  const managed = runCoordinator(store, root, {
    signal: lifetime.signal,
    shouldDeferRestore: true,
    wakeDeadline: (run: string): void => wakeRun?.(run),
    changed,
    failed: options.failed,
  });
  managed.bindSubprograms(lazySubprogramBridge(() => loops));
  const groups = new BatchRunner(store, managed, lifetime.signal, { shouldDeferPump: true });
  loops = new SpawnedLoops(store, root, { managed, groups, signal: lifetime.signal, failed: options.failed });
  wakeRun = (run: string): void => routeWake(run, { groups, children: childrenRef, managed });
  const children = new Attachments(store, managed, { root, signal: lifetime.signal, groups });
  groups.bindCancel((run: string) => children.cancelRun(run));
  childrenRef = children;
  sweepHeld(managed.sweepHeld, lifetime.signal, options.failed);
  managed.restore();
  children.restore();
  groups.restore();
  loops.restore();
  tapBundle.projection.restore();
  const dispatch = dispatcher(store, root, {
    journal: options.journal,
    children,
    groups,
    managed,
    projection: tapBundle.projection,
    changed,
  });
  return {
    lifetimeSignal: lifetime.signal,
    taps: tapBundle.taps,
    children,
    dispatch,
    sideCommand: createSideCommand(store, { ...tapBundle, wake: wakeRun }),
  };
}

export { startProgramCoordinators };
