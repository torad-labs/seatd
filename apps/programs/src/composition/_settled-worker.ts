import { compileReactions } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { binding, objective, rules, run } from "./_inspection.ts";
import type { SettlementContext } from "./run-settlement.ts";

const CLEANUP_MS = 1000;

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

/** One worker that takes the shared workspace `root` for itself. */
function workerIn(root: string): Lifetime["plan"] {
  return compileReactions("inspection", rules, {
    objective: {
      ...objective,
      endpoint: {
        template: { id: "worker", adapter: "test", argv: ["worker"], cwd: root, workspace: "shared" },
        catalog: { adapter: "test", revision: "v1" },
        actions: ["inspect"],
        cleanupMs: CLEANUP_MS,
      },
    },
  });
}

/** The run `run`, opened in `root` with its worker's lock taken, then closed by a passed inspection. */
function closedWorker(ctx: SettlementContext, root: string): Lifetime {
  const { rows, journal } = ctx;
  const row: Lifetime = { run, key: "worker", subject: "record", started: 1, plan: workerIn(root) };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  rows.acquireWorkspaceLock(canonicalWorkspace(root).environmentId, root, run, "worker");
  rows.bind(row, live, journal);
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  const request = journal.commit(run, 1, { at: 1, input: { kind: "dispatch", binding } })?.request;
  if (!request) {
    throw new Error("Missing inspection request");
  }
  const receipt = { request, application: "proof", outcome: "check.passed" };
  journal.commit(run, 2, { at: 1, input: { kind: "receipt", receipt } });
  journal.commit(run, journal.read(run).revision, { at: 1, input: { kind: "reduce" } });
  return row;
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

export { closedWorker, heldDaemon, SEEN, settlementContext, workerIn };
