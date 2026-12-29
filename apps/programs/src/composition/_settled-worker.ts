import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { binding, run, workerPlan } from "./_inspection.ts";
import type { SettlementContext } from "./run-settlement.ts";

const CLEANUP_MS = 1000;
const CLEANUP_BY_WORKSPACE: Record<"shared" | "isolated", number> = { shared: CLEANUP_MS, isolated: 80 };

function settlementContext(store: WorkflowStore, root: string): SettlementContext {
  const rows = new Endpoints(store);
  return {
    root,
    store,
    rows,
    journal: new ReactionStore(store),
    servicePool: new ServicePool(rows),
    host: { signal: new AbortController().signal, changed: () => undefined },
    timers: new Map(),
  };
}

function bindWorker(ctx: SettlementContext, workspace: "shared" | "isolated" = "shared"): Lifetime {
  const { root, rows, journal } = ctx;
  const plan = workerPlan(workspace, root, CLEANUP_BY_WORKSPACE[workspace]);
  const row: Lifetime = { run, key: "worker", subject: "record", started: 1, plan };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  if (workspace === "shared") {
    rows.acquireWorkspaceLock(canonicalWorkspace(root).environmentId, root, run, "worker");
  }
  rows.bind(row, live, journal);
  return row;
}

function closedWorker(ctx: SettlementContext, workspace: "shared" | "isolated" = "shared"): Lifetime {
  const row = bindWorker(ctx, workspace);
  passInspection(ctx);
  return row;
}

function secondWorker(ctx: SettlementContext): Lifetime {
  const plan = workerPlan("shared", ctx.root, CLEANUP_MS);
  const second: Lifetime = { run: "second", key: "second", subject: "record", started: 1, plan };
  ctx.rows.save(second);
  return second;
}

function passInspection({ journal }: SettlementContext, result = "check.passed"): void {
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  const request = journal.commit(run, 1, { at: 1, input: { kind: "dispatch", binding } })?.request;
  if (!request) {
    throw new Error("Missing inspection request");
  }
  const receipt = {
    request,
    application: "proof",
    outcome: result,
    ...(result !== "check.passed" && { fields: {} }),
  };
  journal.commit(run, 2, { at: 1, input: { kind: "receipt", receipt } });
  journal.commit(run, journal.read(run).revision, { at: 1, input: { kind: "reduce" } });
}

function controlledRetireLaunch(dirPath: string): {
  markSettled(): void;
  reply(): { readonly ok: true; readonly result: Record<string, string | boolean> };
} {
  let status = "retiring";
  return {
    markSettled(): void {
      status = "settled";
    },
    reply: () => ({
      ok: true,
      result: {
        launchKey: "worker",
        scoped: true,
        declaration: "worker",
        status,
        cwd: dirPath,
        directory: dirPath,
        session: `${run}:worker`,
        seat: "worker",
        episode: "seat_1",
      },
    }),
  };
}

interface Seat {
  state: "running" | "exited";
  episode: string;
  end?: { reason: string; at: number; exitCode: number | null; signal: null };
}

/** The end of a run whose process the daemon saw exit. */
const SEEN = { reason: "natural", at: 1, exitCode: 0, signal: null } as const;

/**
 * A daemon that refuses to release the worker until `free()`, says of the worker's seat what `seat`
 * returns, and starts no tool.
 */
function heldDaemon(root: string, seat: () => Seat): Disposable & { free(): void } {
  let isFree = false;
  return Object.assign(
    standIn(root, [...Object.values(MANAGED_CAPABILITY), SEAT_DONE_CAPABILITY], {
      launch: () => ({ ok: false, error: "BACKEND_DENIED", reason: "no launch in this test" }),
      release: ({ bundle = "" }: JsonObject) => {
        if (!isFree) {
          return { ok: false, error: "BACKEND_DENIED", reason: "release refused" };
        }
        return { ok: true, result: { bundle, ids: ["any"], released: true } };
      },
      undefined: () => ({ ok: true, result: { seat: "worker", ...seat() } }),
    }),
    {
      free: (): void => {
        isFree = true;
      },
    },
  );
}

export type { Seat };
export {
  bindWorker,
  closedWorker,
  controlledRetireLaunch,
  heldDaemon,
  passInspection,
  SEEN,
  secondWorker,
  settlementContext,
};
