import { expect, test } from "bun:test";
import { cap, on, program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { replayProgram } from "../run/_replay-program.ts";
import { clusterChecker } from "../run/cluster-runtime.service.ts";
import type { CapabilityLive, Lifetime } from "../run/lifetime.types.ts";
import { launch } from "../run/program.service.ts";
import type { Binding, Cut, Request } from "../run/reactions.types.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { admittedServices } from "../run/service-ticket.policy.ts";

const TIMEOUT_MS = 60_000;
const BUDGET_LIMIT = 4;
const THIRD_SEQ = 3;
const FOURTH_SEQ = 4;
const FIFTH_SEQ = 5;

function buildProviderLossPlan(): ProgramPlan {
  const sharedCap = cap.service("capacity", {
    access: "shared",
    lease: "request",
    revision: "1",
    cmd: ["bun", "capacity.ts"],
    cwd: "/tmp",
    io: "jsonl",
    capacity: 1,
    queue: BUDGET_LIMIT,
    actions: {
      ask: {
        input: { runId: "string" },
        outcomes: {
          granted: { workers: "number" },
          providerLost: { providerLost: "boolean", reason: "string" },
        },
        onProviderLost: "providerLost",
        retry: { maxAttempts: 2, backoffMs: 0, retryOutcomes: ["providerLost"] },
      },
      mutate: { input: { runId: "string" }, outcomes: { mutated: {}, failed: { reason: "string" } } },
    },
  });
  return verifiedPlan(
    compileProgram(
      program({
        name: "service-provider-loss-test",
        caps: [sharedCap],
        limit: BUDGET_LIMIT,
        timeoutMs: TIMEOUT_MS,
        initial: { runId: "r-1" },
        rules: [
          on({ id: "ask-cap", when: "program.started" }, ({ request }) =>
            request("capacity.ask", { runId: "runId" }),
          ),
          on({ id: "do-mutate", when: "granted" }, ({ request }) =>
            request("capacity.mutate", { runId: "runId" }),
          ),
          on({ id: "done", when: "mutated" }, ({ stop }) => stop("success")),
          on({ id: "failed", when: "failed" }, ({ stop }) => stop("failure")),
          on({ id: "lost", when: "providerLost" }, ({ stop }) => stop("failure")),
        ],
      }),
    ),
  );
}

interface ServiceCapLivesFixture {
  readonly serviceBinding: Binding;
  readonly capLives: Readonly<Record<string, CapabilityLive>>;
}

function buildCapLives(): ServiceCapLivesFixture {
  const serviceBinding: Binding = {
    launch: "gen-1",
    realm: { run: "service:capacity", id: "capacity", revision: 1 },
    child: "capacity",
    generation: 1,
  };
  return {
    serviceBinding,
    capLives: {
      capacity: {
        kind: "service",
        serviceId: "capacity",
        revision: "1",
        ticketId: "ticket-1",
        binding: serviceBinding,
      },
    },
  };
}

interface RetiredServiceRunFixture {
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly servicePool: ServicePool;
  readonly row: Lifetime & { readonly live: NonNullable<Lifetime["live"]> };
  readonly askRequest: Request;
  readonly at: number;
  readonly admission: ReturnType<typeof launch>;
}

function setupRetiredServiceRun(store: WorkflowStore, plan: ProgramPlan): RetiredServiceRunFixture {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const servicePool = new ServicePool(rows);
  const at = Date.now();
  const { serviceBinding, capLives } = buildCapLives();
  const admission = {
    ...launch({ plan, run: "svc-loss-run", input: "r-1" }, "svc-loss-key"),
    ...admittedServices(plan, capLives),
  };
  const row = {
    run: "svc-loss-run",
    plan,
    key: "svc-loss-key",
    started: at,
    subject: "r-1",
    live: {
      binding: admission.binding,
      source: "cluster:svc-loss-run",
      child: 1,
      attempt: 1,
      episode: "ep-1",
      seat: "seat-run",
    },
    capLives,
  };
  rows.save(row);
  journal.admit(admission, at);
  journal.commit("svc-loss-run", 0, { at, input: { kind: "reduce" } });
  const askRequest = journal.read("svc-loss-run").cut.request;
  if (askRequest === undefined) {
    throw new Error("Expected capacity.ask request");
  }
  journal.commit("svc-loss-run", 1, {
    at,
    input: { kind: "dispatch", binding: admission.binding },
    serviceLaunch: serviceBinding,
  });
  return { rows, journal, servicePool, row, askRequest, at, admission };
}

test("onProviderLost turns retired cap.service lookup into retryable receipt while unmarked throws", async () => {
  const plan = buildProviderLossPlan();
  using store = new WorkflowStore(":memory:");
  const { rows, journal, servicePool, row, askRequest, at, admission } = setupRetiredServiceRun(store, plan);
  const abort = new AbortController();
  const checker = clusterChecker(
    { root: "/tmp", rows, broker: rows.broker, servicePool, signal: abort.signal },
    row,
    row.live,
  );
  await expect(checker.lookup(askRequest, "recorded")).rejects.toThrow("retired provider");

  const receipt = await checker.lookup(askRequest);
  expect(receipt).toMatchObject({
    outcome: "providerLost",
    fields: { providerLost: true, reason: "provider_lost" },
  });
  if (receipt === undefined) {
    throw new Error("Expected providerLost receipt");
  }
  const afterRetry = journal.commit("svc-loss-run", 2, { at, input: { kind: "receipt", receipt } });
  expect(afterRetry?.phase).toBe("committed");
  expect(afterRetry?.retry?.attempt).toBe(1);
  expect(afterRetry?.request?.operation).not.toBe(askRequest.operation);

  const strictRequest = { ...askRequest, action: "capacity.mutate", operation: "op-mutate-1" };
  await expect(checker.lookup(strictRequest)).rejects.toThrow("retired provider");

  const retryReq = afterRetry?.request;
  if (retryReq === undefined) {
    throw new Error("Expected retry request");
  }
  journal.commit("svc-loss-run", THIRD_SEQ, { at, input: { kind: "dispatch", binding: admission.binding } });
  journal.commit("svc-loss-run", FOURTH_SEQ, {
    at,
    input: { kind: "receipt", receipt: { ...receipt, request: retryReq, application: "retry-loss" } },
  });
  const closed: Cut | undefined = journal.commit("svc-loss-run", FIFTH_SEQ, {
    at,
    input: { kind: "reduce" },
  });
  if (closed === undefined) {
    throw new Error("Expected closed cut");
  }
  expect(closed.disposition).toBe("failure");
  expect(await replayProgram(journal.history("svc-loss-run"))).toEqual(closed);
});
