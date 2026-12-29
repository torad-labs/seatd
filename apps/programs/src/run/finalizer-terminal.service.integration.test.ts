import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { ATTEMPT_LEASES_CAPABILITY } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { deterministicUuidV4 } from "./cluster-order.policy.ts";
import { drainFinalizerStack } from "./finalizer-drain.service.ts";
import { exitedTerminals, terminalRecovery, terminatingChecker } from "./finalizer-terminal.service.ts";
import { recoverLeases } from "./lease-recovery.adapter.ts";
import type { LeaseFenceRecord, Lifetime, TerminalLive } from "./lifetime.types.ts";
import { type Binding, replay } from "./reactions.policy.ts";
import type { Input } from "./reactions.types.ts";
import { terminalChecker } from "./terminal-endpoint.adapter.ts";

const timeoutMs = 10_000;
const run = "report";
const seat = "worker";
const episode = "seat_1";
const binding: Binding = {
  launch: "launch",
  realm: { run, id: "term", revision: 1 },
  child: seat,
  generation: 1,
};

function commit(store: WorkflowStore, input: Input): void {
  const journal = new ReactionStore(store);
  const { revision } = journal.read(run);
  if (!journal.commit(run, revision, { input, at: revision + 1 })) {
    throw new Error("Lost journal ownership");
  }
}

function terminalPlan(cwd: string, action: string): ProgramPlan {
  const term = cap.endpoint("term", {
    kind: "terminal",
    mode: "exclusive",
    endpoint: {
      template: { id: "term", cwd, workspace: "shared", argv: ["worker"], adapter: "terminal" },
      actions: ["readScreen", action],
      catalog: { adapter: "terminal", revision: "1" },
      cleanupMs: timeoutMs,
    },
  });
  const caps = [term];
  return compileProgram(
    program({
      name: "report",
      initial: {},
      reducers: [],
      caps,
      rules: [
        on({ id: "open", when: "program.started" }, ({ request, onExit }) =>
          request("term.readScreen", {}, { onExit: [onExit(`term.${action}`, { cap: "term" })] }),
        ),
        on({ id: "end", when: "terminal.ok" }, ({ stop }) => stop("success")),
        on({ id: "fail", when: "terminal.failed" }, ({ stop }) => stop("failure")),
      ],
    }),
    {
      caps,
      action: "term.readScreen",
      timeoutMs,
      contract: {
        scope: "read",
        limit: 1,
        proof: "terminal.ok",
        effects: { "term.readScreen": { input: {}, outcomes: { "terminal.ok": {}, "terminal.failed": {} } } },
      },
    },
  );
}

function claimed(store: WorkflowStore, cwd: string, action: string): Lifetime {
  const plan = terminalPlan(cwd, action);
  const journal = new ReactionStore(store);
  journal.admit(
    {
      run,
      plan,
      objective: plan.objective,
      principal: "host",
      binding,
      launchKey: binding.launch,
      input: "report",
      version: 1,
    },
    0,
  );
  commit(store, { kind: "reduce" });
  commit(store, { kind: "dispatch", binding });
  const { request } = journal.read(run).cut;
  if (!request) {
    throw new Error("Missing screen request");
  }
  commit(store, {
    kind: "receipt",
    receipt: { request, application: "read", outcome: "terminal.ok", fields: {} },
  });
  commit(store, { kind: "reduce" });
  const top = journal.read(run).cut.finalizers?.[0];
  if (!top) {
    throw new Error("Missing terminal cleanup");
  }
  commit(store, { kind: "claimFinalizer", id: top.id, binding });
  const live: TerminalLive = { binding, episode, seat, cwd, kind: "terminal" };
  const lease = {
    environmentId: crypto.randomUUID(),
    leaseId: crypto.randomUUID(),
    generation: episode,
    fence: 1,
  } as const;
  const row: Lifetime = {
    run,
    plan,
    key: binding.launch,
    subject: "report",
    started: 0,
    capLives: { term: live },
    leaseBindings: { term: lease },
  };
  new Endpoints(store).save(row);
  return row;
}

function terminalDaemon(
  root: string,
  lease: LeaseFenceRecord,
  exit: { answer: string; reason: string },
): Disposable {
  const inventory = {
    ...lease,
    state: "quarantined",
    endReason: "released",
    expiresAtMs: Date.now() + timeoutMs,
    runId: deterministicUuidV4(["run", run]),
    episodeId: deterministicUuidV4(["episode", run, "term"]),
  };
  const producerEpoch = crypto.randomUUID();
  return standIn(root, [SEAT_DONE_CAPABILITY, ATTEMPT_LEASES_CAPABILITY], {
    undefined: (args: JsonObject) => {
      if (args.action === "inspect") {
        return { ok: true, result: { producerEpoch, environments: [inventory], hasMore: false } };
      }
      if (args.seat === seat && args.episode === episode) {
        return {
          ok: true,
          result: { seat, episode: exit.answer, state: "exited", end: { reason: exit.reason } },
        };
      }
      return { ok: false, error: "BACKEND_DENIED", reason: "Not the original episode" };
    },
  });
}

for (const verb of ["close", "stop", "kill"]) {
  test(`a released ${verb} claim needs the exit of the original episode across reopen`, async () => {
    using root = replayDirectory();
    const path = `${root.path}/work.sqlite`;
    {
      using first = new WorkflowStore(path);
      claimed(first, root.path, verb);
    }
    using db = new WorkflowStore(path);
    const row = new Endpoints(db).read(run);
    const lease = row?.leaseBindings?.term;
    const live = row?.capLives?.term;
    const term = row?.plan.caps?.[0];
    if (!(row && lease && live?.kind === "terminal" && term?.kind === "terminal")) {
      throw new Error("Lost terminal identity");
    }
    const exit = { answer: "seat_2", reason: "killed" };
    using _edge = terminalDaemon(root.path, lease, exit);
    const journal = new ReactionStore(db);
    const { cut } = journal.read(run);
    expect(cut.disposition).toBe("settling");
    const limit = { deadline: Date.now() + timeoutMs, signal: new AbortController().signal };
    const restored = await recoverLeases(row, {
      root: root.path,
      limit,
      terminalReads: terminalRecovery(row, cut),
    });
    expect(restored.leaseBindings?.term).toEqual(lease);
    const checker = terminatingChecker(
      terminalChecker(
        root.path,
        {
          run,
          capId: "term",
          key: row.key,
          endpoint: term.endpoint,
          deadline: limit.deadline,
        },
        { live, signal: limit.signal },
      ),
      restored,
      { root: root.path, ...limit },
    );
    const opts = { journal, run, checker, bindingFor: () => binding };
    await expect(drainFinalizerStack(opts)).rejects.toThrow("outcome: none");
    expect(journal.read(run).cut).toEqual(cut);
    exit.answer = episode;
    exit.reason = "daemonShutdown";
    await expect(drainFinalizerStack(opts)).rejects.toThrow("outcome: none");
    exit.reason = "killed";
    await drainFinalizerStack(opts);
    await drainFinalizerStack(opts);
    expect(exitedTerminals(restored, journal.read(run).cut).has("term")).toBe(true);
    commit(db, { kind: "settleCleanup", result: "proven" });
    expect(replay(journal.history(run))).toMatchObject({
      disposition: "success",
      cleanup: "proven",
      finalizers: [{ status: "drained", receipt: { fields: { seat, episode, state: "exited" } } }],
    });
  });
}
