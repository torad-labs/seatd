import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type { TapAckRequest, TapDeltaPage, TapDeltaRequest, TapDeltaSource } from "@seatd/signals/types";
import { ensureDirectory } from "../adapters/host-files/confined-path.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Choices } from "../adapters/sqlite/choices.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { Taps } from "../adapters/sqlite/taps.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";

const READ_ONLY_ACTIONS = new Set(["show", "inspect", "replay", "archive", "cursors", "inventory"]);

function errorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function logProjectionGap(message: string): void {
  void Bun.stderr.write(message).catch(reportError);
}

function parentDirectoryOf(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) {
    return "/";
  }
  return filePath.slice(0, slash);
}

function localTapSource(taps: Taps): TapDeltaSource {
  return {
    deltas({ run, subscriber, revision, after, limit }: TapDeltaRequest): Promise<TapDeltaPage> {
      const page = taps.submit({ action: "deltas", id: run, subscriber, revision, after, limit }, "host");
      return Promise.resolve(JSON.parse(JSON.stringify(page)));
    },
    ack({ run, subscriber, revision, through }: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      const reply = taps.submit({ action: "ack", id: run, subscriber, revision, through }, "host");
      return Promise.resolve(JSON.parse(JSON.stringify(reply)));
    },
  };
}

class TapProjection {
  private readonly taps: Taps;
  private readonly journal: ReactionStore;
  private readonly source: TapDeltaSource;
  private chain: Promise<void> = Promise.resolve();

  constructor(taps: Taps, journal: ReactionStore) {
    this.taps = taps;
    this.journal = journal;
    this.source = localTapSource(taps);
  }

  bind(rootId: string, destination: string): void {
    if (!destination.startsWith("/") || destination.includes("\0")) {
      throw new Error("Expected an absolute --signals SQLite path");
    }
    ensureDirectory(parentDirectoryOf(destination));
    using _verified = new SqliteSignalStore(destination);
    this.taps.bindSink(rootId, destination);
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.chain.then(step);
    this.chain = next.catch((error: unknown) => {
      logProjectionGap(`Signal tap projection gap: ${errorReason(error)}\n`);
    });
    return next;
  }

  private async syncRun(run: string, destination: string): Promise<void> {
    if (!this.journal.list().includes(run)) {
      return;
    }
    this.taps.activate(run);
    const admission = this.journal.admission(run);
    ensureDirectory(parentDirectoryOf(destination));
    using signalStore = new SqliteSignalStore(destination);
    const subscriber = new SignalSubscriber(this.source, signalStore);
    await subscriber.follow(run, admission.plan);
  }

  notify(run: string): void {
    const destination = this.taps.resolveSink(run);
    if (destination === undefined) {
      return;
    }
    void this.enqueue(() => this.syncRun(run, destination)).catch((error: unknown) => {
      logProjectionGap(`Signal tap projection failed for ${JSON.stringify(run)}: ${errorReason(error)}\n`);
    });
  }

  restore(): void {
    if (this.taps.sinkRuns().length === 0) {
      return;
    }
    void this.flush().catch((error: unknown) => {
      logProjectionGap(`Signal tap restore failed: ${errorReason(error)}\n`);
    });
  }

  async flush(): Promise<void> {
    const targets = this.taps.sinkRuns();
    if (targets.length === 0) {
      await this.chain;
      return;
    }
    await this.enqueue(() =>
      this.taps.sinkRuns().reduce(async (prior, target) => {
        await prior;
        await this.syncRun(target.run, target.destination);
      }, Promise.resolve()),
    );
  }
}

interface CoordinatorTapBundle {
  readonly taps: Taps;
  readonly projection: TapProjection;
  onRunChanged(id: string): void;
}

function startCoordinatorTapProjection(store: WorkflowStore, journal: ReactionStore): CoordinatorTapBundle {
  const taps = new Taps(store);
  const projection = new TapProjection(taps, journal);
  for (const id of journal.list()) {
    taps.activate(id);
  }
  return {
    taps,
    projection,
    onRunChanged(id: string): void {
      taps.activate(id);
      projection.notify(id);
    },
  };
}

function bindCommandSignals(
  projection: TapProjection,
  command: { readonly action: string; readonly id: string; readonly signals?: string },
): void {
  if ((command.action === "run" || command.action === "batch") && command.signals !== undefined) {
    projection.bind(command.id, command.signals);
  }
}

async function flushCommandProjection(projection: TapProjection, action: string): Promise<void> {
  if (!READ_ONLY_ACTIONS.has(action)) {
    await projection.flush();
  }
}

function resolveBatchSlotTarget(batches: Batches, payload: JsonObject): JsonObject {
  if (typeof payload.slotId !== "string" || typeof payload.id !== "string") {
    return payload;
  }
  const group = batches.read(payload.id);
  if (!group) {
    throw new Error("Unknown batch");
  }
  const slot = group.slots.find((candidate) => candidate.id === payload.slotId);
  if (!slot) {
    throw new Error("Missing batch slotId");
  }
  const { slotId: _slotId, ...rest } = payload;
  const { selection } = payload;
  if (isJsonObjectValue(selection) && selection.run === payload.id) {
    return { ...rest, id: slot.run, selection: { ...selection, run: slot.run } };
  }
  return { ...rest, id: slot.run };
}

function createSideCommand(
  store: WorkflowStore,
  options: { readonly taps: Taps; readonly projection: TapProjection; wake(run: string): void },
): (payload: JsonObject, actor: string) => unknown {
  const { taps, projection, wake } = options;
  const choices = new Choices(store);
  const batches = new Batches(store);
  return function sideCommand(rawPayload: JsonObject, actor: string): unknown {
    const payload = resolveBatchSlotTarget(batches, rawPayload);
    if (payload.action === "decisions" && actor === "host" && typeof payload.id === "string") {
      return choices.inspect(payload.id);
    }
    if (payload.action !== "menu" && payload.action !== "select") {
      const reply = taps.submit(payload, actor);
      if (payload.action === "annotate") {
        return projection.flush().then(() => reply);
      }
      return reply;
    }
    const { reply, resume } = choices.submit(payload, actor);
    if (resume !== undefined) {
      wake(resume);
    }
    return reply;
  };
}

async function withOfflineTapProjection(
  store: WorkflowStore,
  options: {
    readonly command: { readonly action: string; readonly id: string; readonly signals?: string };
    runStep(): Promise<unknown>;
  },
): Promise<unknown> {
  const { command, runStep } = options;
  const projection = new TapProjection(new Taps(store), new ReactionStore(store));
  if (command.action === "run" && command.signals !== undefined) {
    projection.bind(command.id, command.signals);
  }
  const output = await runStep();
  await flushCommandProjection(projection, command.action);
  return output;
}

export {
  bindCommandSignals,
  createSideCommand,
  flushCommandProjection,
  startCoordinatorTapProjection,
  TapProjection,
  withOfflineTapProjection,
};
