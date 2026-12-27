import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import type { TapAckRequest, TapDeltaPage, TapDeltaRequest, TapDeltaSource } from "@seatd/signals/types";
import { GymViewProjector, type GymViewSnapshot } from "../../../packages/gym/src/views.ts";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import type { BrokerGrantStatus } from "../src/adapters/sqlite/broker-grants.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { exchangeDedicated as exchange } from "../src/control/socket.adapter.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import type { Menu, Receipt, Selection } from "../src/run/reactions.types.ts";
import type { buildGymK3Campaign } from "./_multi-role-gym-k3.ts";
import type { GymK3Paths } from "./_multi-role-gym-k3-env.ts";

const RUN_ID = "gate2-school-k3";

function failed(error: unknown): never {
  throw error;
}

async function wire<T>(daemon: PlainDaemon, payload: Record<string, unknown>): Promise<T> {
  let { token } = daemon;
  if (typeof payload.role === "string") {
    token = (await Bun.file(`${daemon.place.root}/${payload.role}.token`).text()).trim();
  }
  const response = await exchange(`${daemon.place.root}/workflows.sock`, { ...payload, token });
  if (!(isJsonObjectValue(response) && response.ok === true)) {
    throw new Error(`Wire command failed: ${JSON.stringify(response)}`);
  }
  const reply: T = JSON.parse(JSON.stringify(response.reply));
  return reply;
}

function makeTapSource(daemon: PlainDaemon, reader: string): TapDeltaSource {
  return {
    deltas: (req: TapDeltaRequest): Promise<TapDeltaPage> =>
      wire<TapDeltaPage>(daemon, {
        action: "deltas",
        id: req.run,
        role: reader,
        subscriber: req.subscriber,
        revision: req.revision,
        after: req.after,
        limit: req.limit,
      }),
    ack: (req: TapAckRequest): Promise<{ readonly acknowledged: number }> =>
      wire<{ readonly acknowledged: number }>(daemon, {
        action: "ack",
        id: req.run,
        role: reader,
        subscriber: req.subscriber,
        revision: req.revision,
        through: req.through,
      }),
  };
}

async function readJsonLines(path: string): Promise<Record<string, unknown>[]> {
  const text = (await Bun.file(path).text()).trim();
  if (text.length === 0) {
    return [];
  }
  return text.split("\n").map((line): Record<string, unknown> => JSON.parse(line));
}

async function runViewsProjection(
  daemon: PlainDaemon,
  campaign: ReturnType<typeof buildGymK3Campaign>,
  options: { readonly selection: Selection; readonly firstPracticeOp: string },
): Promise<{ readonly snap1: GymViewSnapshot; readonly snap2: GymViewSnapshot }> {
  const { selection, firstPracticeOp } = options;
  const recipient = {
    id: `${selection.decision}:${selection.revision}`,
    actor: "student",
    role: "student",
    checkpoint: selection.checkpoint,
  };
  await wire(daemon, {
    action: "annotate",
    id: RUN_ID,
    record: { operation: firstPracticeOp, version: 1, key: "w2", kind: "choice", fields: recipient },
  });
  await wire(daemon, {
    action: "annotate",
    id: RUN_ID,
    record: { operation: firstPracticeOp, version: 1, key: "w2", kind: "audit", fields: { ok: true } },
  });
  using signalStore = new SqliteSignalStore(`${daemon.place.home}/signals.sqlite`);
  const projector = new GymViewProjector(makeTapSource(daemon, "analyst"), campaign.viewSpec, {
    run: RUN_ID,
    store: signalStore,
  });
  await projector.catchUp();
  const snap1 = projector.snapshot();
  await wire(daemon, {
    action: "annotate",
    id: RUN_ID,
    record: { operation: firstPracticeOp, version: 1, key: "w2", kind: "audit", fields: { ok: false } },
  });
  await projector.catchUp();
  const snap2 = projector.snapshot({ after: snap1.through });
  return { snap1, snap2 };
}

interface LiveCampaignReport {
  readonly pausedCut: Cut;
  readonly isDupAccepted: boolean;
  readonly dupRevDelta: number;
  readonly menuOptions: readonly string[];
  readonly finalCut: Cut;
  readonly builderGrantStatus: BrokerGrantStatus | undefined;
  readonly seedDispatchCount: number;
  readonly examCount: number;
  readonly studentCount: number;
  readonly examinerRows: readonly Record<string, unknown>[];
  readonly snap1: GymViewSnapshot;
  readonly snap2: GymViewSnapshot;
  readonly tables: readonly string[];
  readonly dispatches: number;
  readonly practiceCount: number;
  readonly examinerCount: number;
}

async function startAndCheckDuplicate(
  daemon: PlainDaemon,
  store: WorkflowStore,
  campaign: ReturnType<typeof buildGymK3Campaign>,
): Promise<{ readonly pausedCut: Cut; readonly isDupAccepted: boolean; readonly dupRevDelta: number }> {
  const paused = await wire<{ readonly cut: Cut }>(daemon, {
    action: "run",
    id: RUN_ID,
    plan: campaign.plan,
    objective: campaign.objective,
    subject: "curriculum-k3",
  });
  await wire(daemon, { action: "subscribe", id: RUN_ID, profile: campaign.tapProfile });
  const journal = reactions(store);
  const thirdReceipt = journal
    .history(RUN_ID)
    .entries.filter(
      (entry): entry is typeof entry & { input: { kind: "receipt"; receipt: Receipt } } =>
        entry.input.kind === "receipt" && entry.input.receipt.request.action === "practice.warmup",
    )
    .at(-1)?.input.receipt;
  const revBeforeDup = journal.read(RUN_ID).revision;
  const dupReply = await exchange(`${daemon.place.root}/workflows.sock`, {
    token: daemon.token,
    action: "answer",
    id: RUN_ID,
    receipt: thirdReceipt,
  });
  return {
    pausedCut: paused.cut,
    isDupAccepted: isJsonObjectValue(dupReply) && dupReply.ok === true,
    dupRevDelta: journal.read(RUN_ID).revision - revBeforeDup,
  };
}

function practiceOperation(fullHistory: History): string {
  const practice = fullHistory.entries.find(
    (entry) => entry.input.kind === "receipt" && entry.input.receipt.request.action === "practice.run",
  );
  if (practice?.input.kind !== "receipt") {
    const trace = fullHistory.entries.map(({ cut }) => [
      cut.phase,
      cut.event,
      cut.request?.action,
      cut.ruleFailure,
    ]);
    throw new Error(`Missing practice receipt: ${JSON.stringify(trace)}`);
  }
  return practice.input.receipt.request.operation;
}

async function runLiveGymK3Campaign(
  daemon: PlainDaemon,
  paths: GymK3Paths,
  campaign: ReturnType<typeof buildGymK3Campaign>,
): Promise<LiveCampaignReport> {
  using store = new WorkflowStore(`${paths.root}/workflows.sqlite`);
  using _host = programHost(store, paths.root, { failed });
  const start = await startAndCheckDuplicate(daemon, store, campaign);
  const menu = await wire<Menu>(daemon, { action: "menu", id: RUN_ID, role: "student" });
  const selection: Selection = {
    run: RUN_ID,
    decision: menu.decision,
    revision: menu.revision,
    checkpoint: menu.checkpoint,
    option: "propose",
  };
  await wire(daemon, { action: "select", id: RUN_ID, role: "student", selection });
  const finished = await wire<{ readonly cut: Cut }>(daemon, { action: "recover", id: RUN_ID });
  const [grant] = store.db
    .query<{ launchKey: string }, [string]>("SELECT launch_key AS launchKey FROM broker_grants WHERE run=?")
    .all(RUN_ID);
  const fullHistory = reactions(store).history(RUN_ID);
  const firstPracticeOp = practiceOperation(fullHistory);
  const views = await runViewsProjection(daemon, campaign, { selection, firstPracticeOp });
  const tables = store.db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((row) => row.name);
  const examinerRows = await readJsonLines(paths.examinerLedger);
  let builderGrantStatus: BrokerGrantStatus | undefined;
  if (grant !== undefined) {
    builderGrantStatus = new Broker(store.db).boundStatus(grant.launchKey);
  }
  return {
    ...start,
    menuOptions: menu.options,
    finalCut: finished.cut,
    builderGrantStatus,
    seedDispatchCount: fullHistory.entries.filter(
      (entry) => entry.input.kind === "dispatch" && entry.cut.request?.action === "trainer.seed",
    ).length,
    examCount: fullHistory.entries.filter(
      (entry) => entry.input.kind === "receipt" && entry.input.receipt.request.action === "examiner.score",
    ).length,
    studentCount: (await readJsonLines(paths.studentLedger)).length,
    examinerRows,
    ...views,
    tables,
    dispatches: fullHistory.entries.filter((entry) => entry.input.kind === "dispatch").length,
    practiceCount: (await readJsonLines(paths.practiceLedger)).length,
    examinerCount: examinerRows.length,
  };
}

async function replayGymK3Campaign(
  daemon: PlainDaemon,
  paths: GymK3Paths,
): Promise<{
  readonly replayed: Cut;
  readonly dispatches: number;
  readonly practiceCount: number;
  readonly examinerCount: number;
}> {
  using reopenedStore = new WorkflowStore(`${paths.root}/workflows.sqlite`);
  using _reopenedHost = programHost(reopenedStore, paths.root, { failed });
  const replayed = await wire<Cut>(daemon, { action: "replay", id: RUN_ID });
  const afterHistory: History = reactions(reopenedStore).history(RUN_ID);
  return {
    replayed,
    dispatches: afterHistory.entries.filter((entry) => entry.input.kind === "dispatch").length,
    practiceCount: (await readJsonLines(paths.practiceLedger)).length,
    examinerCount: (await readJsonLines(paths.examinerLedger)).length,
  };
}

export { replayGymK3Campaign, runLiveGymK3Campaign };
