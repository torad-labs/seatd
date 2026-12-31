import { expect, test } from "bun:test";
import { MAX_REQUESTS, on, program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "../run/program.service.ts";
import { replay, replayEpoch } from "../run/reactions.policy.ts";
import type { Receipt } from "../run/reactions.types.ts";
import type { ServiceEpochSummary } from "../run/service-epoch.policy.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { admittedServices } from "../run/service-ticket.policy.ts";
import {
  buildKeeperPlan,
  drainPendingFinalizers,
  driveJobRequests,
  EXPECTED_ARCHIVED_EPOCHS,
  keeperServiceCap,
  OVER_CEILING,
  THIRD_EPOCH,
  TIMEOUT_MS,
  TOTAL_SERVICE_REQUESTS,
} from "./_service-epoch-compaction.ts";
import { causalInspection } from "./causal-inspection.ts";

interface PopulatedServiceState {
  readonly serviceEpoch: number | undefined;
  readonly checksCompleted: unknown;
  readonly isLeaseActive: boolean;
  readonly hasArmedKeeper: boolean;
  readonly drainedCount: number;
  readonly revisionBeforeDup: number;
  readonly revisionAfterDup: number;
  readonly firstReceipt: Receipt;
  readonly epochs: readonly ServiceEpochSummary[];
  readonly liveInspection: unknown;
}

async function admitKeeperWithLease(
  store: WorkflowStore,
  options: { readonly plan: ProgramPlan; readonly run: string; readonly key: string; readonly input: string },
): Promise<{
  readonly rows: Endpoints;
  readonly pool: ServicePool;
  readonly journal: ReactionStore;
  readonly ticketId: string;
  readonly binding: ReturnType<typeof launch>["binding"];
}> {
  const rows = new Endpoints(store);
  const pool = new ServicePool(rows);
  const journal = new ReactionStore(store);
  const lease = await pool.acquire(options.run, keeperServiceCap, {
    signal: new AbortController().signal,
    deadline: Date.now() + TIMEOUT_MS,
  });
  const baseAdmission = launch({ plan: options.plan, run: options.run, input: options.input }, options.key);
  const services = admittedServices(options.plan, {
    keeperSvc: {
      kind: "service",
      serviceId: "keeperSvc",
      revision: "svc-r1",
      ticketId: lease.ticketId,
      binding: baseAdmission.binding,
    },
  });
  const admission = { ...baseAdmission, ...services };
  rows.save({
    run: options.run,
    plan: options.plan,
    key: options.key,
    started: 1,
    subject: options.input,
    live: {
      binding: admission.binding,
      source: "host",
      child: 1,
      attempt: 1,
      episode: "ep-1",
      seat: options.run,
    },
  });
  journal.admit(admission, 1);
  return { rows, pool, journal, ticketId: lease.ticketId, binding: admission.binding };
}

async function populateMultiEpochServiceStore(
  dbPath: string,
  plan: ProgramPlan,
  options: { readonly run: string },
): Promise<PopulatedServiceState> {
  using store = new WorkflowStore(dbPath);
  const { run } = options;
  const { pool, journal, ticketId, binding } = await admitKeeperWithLease(store, {
    plan,
    run,
    key: "keeper-key",
    input: "gpu-keeper",
  });
  const firstReceipt = store.db.transaction(() =>
    driveJobRequests(journal, run, { binding, count: TOTAL_SERVICE_REQUESTS }),
  )();
  const { cut } = journal.read(run);
  const activeFinalizers = cut.finalizers ?? [];
  const revisionBeforeDup = journal.read(run).revision;
  journal.commit(run, revisionBeforeDup, {
    at: TOTAL_SERVICE_REQUESTS + 1,
    input: { kind: "receipt", receipt: firstReceipt },
  });
  return {
    serviceEpoch: cut.serviceEpoch,
    checksCompleted: cut.values?.checksCompleted,
    isLeaseActive: pool.isTicketActive("keeperSvc", run, ticketId),
    hasArmedKeeper: activeFinalizers.some(
      (entry) => entry.action.endsWith("releaseKeeper") && entry.status === "armed",
    ),
    drainedCount: activeFinalizers.filter((entry) => entry.status === "drained").length,
    revisionBeforeDup,
    revisionAfterDup: journal.read(run).revision,
    firstReceipt,
    epochs: journal.epochs(run),
    liveInspection: causalInspection(store, run),
  };
}

function shutdownAndDrainService(journal: ReactionStore, run: string, at: number): void {
  const admission = journal.admission(run);
  const pending = Object.values(journal.read(run).cut.awakeables ?? {}).find(
    (record) => record.status === "pending" && record.scopeKey === `job-${TOTAL_SERVICE_REQUESTS}`,
  );
  if (!pending) {
    throw new Error("Missing current job callback");
  }
  journal.commit(run, journal.read(run).revision, {
    at,
    input: { kind: "awake", token: pending.token, payload: {} },
  });
  drainPendingFinalizers(journal, run, { binding: admission.binding, at });
  journal.commit(run, journal.read(run).revision, {
    at,
    input: { kind: "settleCleanup", result: "proven", isResultKept: true },
  });
}

test("mode: service compacts past MAX_REQUESTS = 256 across epochs while preserving receipts, leases, onExit finalizers, and per-epoch replay", async () => {
  const verifiedServicePlan = verifiedPlan(buildKeeperPlan(true));
  using directory = replayDirectory();
  const dbPath = `${directory.path}/workflows.sqlite`;
  const run = "keeper-service";

  const state = await populateMultiEpochServiceStore(dbPath, verifiedServicePlan, { run });
  expect(state.serviceEpoch).toBe(THIRD_EPOCH);
  expect(state.checksCompleted).toBe(TOTAL_SERVICE_REQUESTS);
  expect(state.isLeaseActive).toBe(true);
  expect(state.hasArmedKeeper).toBe(true);
  expect(state.drainedCount).toBe(1);
  expect(state.revisionAfterDup).toBe(state.revisionBeforeDup);
  expect(state.epochs).toMatchObject([
    { epoch: 1, fromSeq: 1, closedRequests: MAX_REQUESTS },
    { epoch: 2, closedRequests: MAX_REQUESTS },
  ]);
  expect(state.epochs).toHaveLength(EXPECTED_ARCHIVED_EPOCHS);
  expect(state.liveInspection).toMatchObject({
    id: run,
    phase: "waiting",
    status: "ready",
    serviceEpoch: THIRD_EPOCH,
  });

  using reopened = new WorkflowStore(dbPath);
  const journal = new ReactionStore(reopened);
  expect(() =>
    journal.commit(run, journal.read(run).revision, {
      at: TOTAL_SERVICE_REQUESTS + 1,
      input: { kind: "receipt", receipt: { ...state.firstReceipt, application: "forged-app" } },
    }),
  ).toThrow("Conflicting receipt");
  expect(replayEpoch(journal.epochHistory(run, 1))).toMatchObject({
    serviceEpoch: 2,
    remaining: MAX_REQUESTS,
  });
  expect(replayEpoch(journal.epochHistory(run, 2))).toMatchObject({
    serviceEpoch: THIRD_EPOCH,
    remaining: MAX_REQUESTS,
  });
  expect(replayEpoch(journal.epochHistory(run, THIRD_EPOCH))).toEqual(journal.read(run).cut);

  shutdownAndDrainService(journal, run, TOTAL_SERVICE_REQUESTS + 2);
  expect(replay(journal.history(run))).toEqual(journal.read(run).cut);
  expect(causalInspection(reopened, run)).toMatchObject({
    disposition: "success",
    terminalLabel: "rollover",
    returned: { checks: TOTAL_SERVICE_REQUESTS },
    serviceEpoch: THIRD_EPOCH,
  });
});

test("finite oneshot programs still enforce MAX_REQUESTS = 256 at compile time and runtime", async () => {
  expect(() =>
    compileProgram(
      program({
        name: "over-limit",
        caps: [keeperServiceCap],
        limit: OVER_CEILING,
        timeoutMs: TIMEOUT_MS,
        initial: {},
        rules: [
          on({ id: "go", when: "program.started" }, ({ request }) =>
            request("keeperSvc.checkHealth", {}, { cap: "keeperSvc" }),
          ),
          on({ id: "done", when: "health.ok" }, ({ stop }) => stop("success")),
        ],
      }),
    ),
  ).toThrow("Expected finite request budget");

  const oneshotPlan = verifiedPlan(buildKeeperPlan(false));
  using store = new WorkflowStore(":memory:");
  const run = "keeper-oneshot";
  const { journal, binding } = await admitKeeperWithLease(store, {
    plan: oneshotPlan,
    run,
    key: "oneshot-key",
    input: "finite",
  });
  driveJobRequests(journal, run, { binding, count: MAX_REQUESTS });
  expect(journal.epochs(run)).toEqual([]);
  expect(journal.read(run).cut.remaining).toBe(0);

  const exhausted = journal.commit(run, journal.read(run).revision, {
    at: OVER_CEILING,
    input: {
      kind: "keyed",
      scope: "jobs",
      key: "job-257",
      event: "job.arrived",
      payload: { job: "job-257" },
    },
  });
  expect(exhausted).toMatchObject({ phase: "closed", disposition: "exhausted" });
});

test("a same-key wake at the service limit keeps the sent request in its epoch until its receipt", async () => {
  using store = new WorkflowStore(":memory:");
  const run = "keeper-queued";
  const { journal, binding } = await admitKeeperWithLease(store, {
    plan: verifiedPlan(buildKeeperPlan(true)),
    run,
    key: "queued-key",
    input: "jobs",
  });
  driveJobRequests(journal, run, { binding, count: MAX_REQUESTS - 1 });
  const at = MAX_REQUESTS;
  const key = "last";
  const job = { kind: "keyed", scope: "jobs", key, event: "job.arrived", payload: { job: key } } as const;
  journal.commit(run, journal.read(run).revision, { at, input: job });
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "dispatch", binding } });
  const { request } = journal.read(run).cut;
  if (!request) {
    throw new Error("Missing last request");
  }
  journal.commit(run, journal.read(run).revision, { at, input: { ...job, eventId: "follow-up" } });
  expect(journal.epochs(run)).toEqual([]);
  expect(journal.read(run).cut).toMatchObject({
    phase: "sent",
    request,
    remaining: 0,
    queuedKeyed: [{ eventId: "follow-up" }],
  });
  const receipt = {
    request,
    application: "last-check",
    outcome: "health.ok",
    fields: {},
    ...(request.ticket && { served: request.ticket.revision }),
  };
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "receipt", receipt } });
  expect(journal.epochs(run)).toHaveLength(1);
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  expect(journal.read(run).cut).toMatchObject({
    phase: "committed",
    serviceEpoch: 2,
    remaining: MAX_REQUESTS - 1,
  });
  expect(replayEpoch(journal.epochHistory(run, 2))).toEqual(journal.read(run).cut);
});
