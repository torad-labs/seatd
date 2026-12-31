import { cap, type ServiceCapability, scope } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { type CheckObjective, MAX_REQUESTS, on, program, reduce, spec } from "@seatd/program/program";
import { compileProgram, type ProgramPlan, type Source } from "@seatd/program/reactions";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { launch } from "../run/program.service.ts";
import type { Receipt } from "../run/reactions.types.ts";

const TIMEOUT_MS = 60_000;
const CLEANUP_MS = 100;
const TOTAL_SERVICE_REQUESTS = 520;
const EXPECTED_ARCHIVED_EPOCHS = 2;
const THIRD_EPOCH = 3;
const OVER_CEILING = 257;

const keeperServiceCap: ServiceCapability = cap.service("keeperSvc", {
  mode: "shared-service",
  serviceId: "keeperSvc",
  revision: "svc-r1",
  capacity: 1,
  queue: 1,
  actions: ["checkHealth", "releaseJob", "releaseKeeper"],
  endpoint: {
    template: { id: "keeperSvc", workspace: "shared", argv: ["keeper"], adapter: "service", cwd: "/tmp" },
    catalog: { adapter: "service", revision: "svc-r1" },
    actions: ["checkHealth", "releaseJob", "releaseKeeper"],
    cleanupMs: CLEANUP_MS,
  },
});

function buildKeeperSource(isServiceMode: boolean): Source {
  return program({
    name: "keeper",
    ...(isServiceMode && { mode: "service" as const }),
    caps: [keeperServiceCap],
    clusters: [
      {
        name: "keeperCluster",
        caps: ["keeperSvc"],
        drainOrder: ["keeperSvc"],
        wires: [],
        budget: { maxActions: MAX_REQUESTS, timeoutMs: TIMEOUT_MS },
      },
    ],
    scopes: [
      scope.keyed("jobs", {
        keyField: "job",
        policy: "replace-by-key",
        events: ["job.arrived"],
      }),
    ],
    initial: { checksCompleted: 0, lastJob: "boot" },
    reducers: [
      reduce({ id: "pinJob", when: "job.arrived" }, { lastJob: "job" }),
      reduce(
        { id: "countCheck", when: "health.ok" },
        {},
        { compute: { checksCompleted: expr.add(expr.state("checksCompleted"), expr.lit(1)) } },
      ),
    ],
    rules: [
      on({ id: "bootCheck", when: "program.started" }, ({ request, onExit }) =>
        request(
          "keeperSvc.checkHealth",
          {},
          {
            cap: "keeperSvc",
            onExit: [onExit("keeperSvc.releaseKeeper", { cap: "keeperSvc" })],
          },
        ),
      ),
      on({ id: "waitOrLoop", when: "health.ok" }, ({ awakeable, stop }) =>
        awakeable("idle.tick", { deadlineMs: TIMEOUT_MS, onExpire: stop("failure") }),
      ),
      on({ id: "handleJob", when: "job.arrived" }, ({ match, request, onExit }) =>
        match([
          {
            guard: expr.eq(expr.mod(expr.state("checksCompleted"), expr.lit(MAX_REQUESTS)), expr.lit(1)),
            intent: request(
              "keeperSvc.checkHealth",
              {},
              {
                cap: "keeperSvc",
                onExit: [onExit("keeperSvc.releaseJob", { cap: "keeperSvc", reads: { job: "lastJob" } })],
              },
            ),
          },
          { intent: request("keeperSvc.checkHealth", {}, { cap: "keeperSvc" }) },
        ]),
      ),
      on({ id: "handleShutdown", when: "idle.tick" }, ({ stop }) => ({
        ...stop("success", expr.object({ checks: expr.state("checksCompleted") })),
        label: "rollover",
      })),
    ],
  });
}

function buildKeeperPlan(isServiceMode: boolean): ProgramPlan {
  const source = buildKeeperSource(isServiceMode);
  const objective: CheckObjective = {
    ...(isServiceMode && { mode: "service" as const }),
    action: "keeperSvc.checkHealth",
    timeoutMs: TIMEOUT_MS,
    caps: [keeperServiceCap],
    ...(source.clusters !== undefined && { clusters: source.clusters }),
    ...(source.scopes !== undefined && { scopes: source.scopes }),
    contract: spec({
      scope: "keeper-scope",
      limit: MAX_REQUESTS,
      proof: "idle.tick",
      emits: { "job.arrived": { job: "string" } },
      awakeables: { "idle.tick": {} },
      effects: {
        "keeperSvc.checkHealth": { cap: "keeperSvc", input: {}, outcomes: { "health.ok": {} } },
      },
    }),
  };
  return compileProgram(source, objective);
}

function drainPendingFinalizers(
  journal: ReactionStore,
  run: string,
  options: { readonly binding: ReturnType<typeof launch>["binding"]; readonly at: number },
): void {
  let draining = (journal.read(run).cut.finalizers ?? []).filter((entry) => entry.status === "draining");
  while (draining.length > 0) {
    const top = draining.at(-1);
    if (!top) {
      break;
    }
    journal.commit(run, journal.read(run).revision, {
      at: options.at,
      input: { kind: "claimFinalizer", id: top.id, binding: options.binding },
    });
    const claimed = journal.read(run).cut.finalizers?.find((entry) => entry.id === top.id);
    if (!claimed?.request) {
      throw new Error("Expected claimed finalizer request");
    }
    let outcome = "job.released";
    if (claimed.action.endsWith("releaseKeeper")) {
      outcome = "keeper.released";
    }
    journal.commit(run, journal.read(run).revision, {
      at: options.at,
      input: {
        kind: "drainFinalizer",
        id: top.id,
        receipt: {
          request: claimed.request,
          application: `fin-app:${top.id}`,
          outcome,
          ...(claimed.request.ticket && { served: claimed.request.ticket.revision }),
        },
      },
    });
    draining = (journal.read(run).cut.finalizers ?? []).filter((entry) => entry.status === "draining");
  }
}

function completeCurrentOutbox(
  journal: ReactionStore,
  run: string,
  options: { readonly binding: ReturnType<typeof launch>["binding"]; readonly stepNumber: number },
): Receipt {
  const at = options.stepNumber;
  if (journal.read(run).cut.phase === "pending") {
    journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  }
  journal.commit(run, journal.read(run).revision, {
    at,
    input: { kind: "dispatch", binding: options.binding },
  });
  const activeReq = journal.read(run).cut.request;
  if (!activeReq) {
    throw new Error(`Missing committed request at step ${options.stepNumber}`);
  }
  const receipt: Receipt = {
    request: activeReq,
    application: `health-${options.stepNumber}`,
    outcome: "health.ok",
    fields: {},
    ...(activeReq.ticket && { served: activeReq.ticket.revision }),
  };
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "receipt", receipt } });
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  return receipt;
}

function driveJobRequests(
  journal: ReactionStore,
  run: string,
  options: { readonly binding: ReturnType<typeof launch>["binding"]; readonly count: number },
): Receipt {
  const firstReceipt = completeCurrentOutbox(journal, run, { binding: options.binding, stepNumber: 1 });
  for (let index = 2; index <= options.count; index += 1) {
    const jobKey = `job-${index}`;
    journal.commit(run, journal.read(run).revision, {
      at: index,
      input: { kind: "keyed", scope: "jobs", key: jobKey, event: "job.arrived", payload: { job: jobKey } },
    });
    drainPendingFinalizers(journal, run, { binding: options.binding, at: index });
    completeCurrentOutbox(journal, run, { binding: options.binding, stepNumber: index });
  }
  return firstReceipt;
}

export {
  buildKeeperPlan,
  drainPendingFinalizers,
  driveJobRequests,
  EXPECTED_ARCHIVED_EPOCHS,
  keeperServiceCap,
  OVER_CEILING,
  THIRD_EPOCH,
  TIMEOUT_MS,
  TOTAL_SERVICE_REQUESTS,
};
