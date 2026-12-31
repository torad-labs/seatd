import { expect, test } from "bun:test";
import { type CheckObjective, on, program, spec } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import { storeDirectory } from "../adapters/sqlite/_tap.ts";
import { consoleRead } from "../adapters/sqlite/console.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../run/reactions.policy.ts";
import type { Cut, Input } from "../run/reactions.types.ts";
import { admitPreview, baseBinding } from "./_keyed-preview.ts";
import { causalInspection } from "./causal-inspection.ts";

const WALL_CLOCK_START_MS = 1_700_000_000_000;
const WALL_CLOCK_BEFORE_EXPIRE_MS = 1_700_000_000_050;
const WALL_CLOCK_AFTER_EXPIRE_MS = 1_700_000_000_150;
const SHORT_DEADLINE_MS = 100;
const REV_AFTER_STALE = 3;
const REV_AFTER_FIRST_DRAIN = 4;

/** Answers a callback the way the host does: a repeat gets the settled cut, anything else is committed. */
function answer(
  journal: ReactionStore,
  run: string,
  token: string,
  { head, at }: { head: string | number; at: number },
): Cut | undefined {
  const payload = { head };
  return (
    journal.priorWake(run, token, payload) ??
    journal.commit(run, journal.read(run).revision, { input: { kind: "awake", token, payload }, at })
  );
}

function setupSupersededHead(
  journal: ReactionStore,
  run: string,
): {
  readonly head13Token: string;
  readonly firstFinId: string;
  readonly lastFinId: string;
} {
  admitPreview(journal, run, false);
  const head13 = journal.commit(run, 0, {
    input: {
      kind: "keyed",
      scope: "heads",
      key: "head-13",
      event: "head.changed",
      payload: { head: "head-13" },
    },
    at: 10,
  });
  const head13Token = Object.keys(head13?.awakeables ?? {})[0] ?? "";
  journal.commit(run, 1, {
    input: {
      kind: "keyed",
      scope: "heads",
      key: "head-14",
      event: "head.changed",
      payload: { head: "head-14" },
    },
    at: 20,
  });
  const afterStale = journal.commit(run, 2, {
    input: {
      kind: "keyed",
      scope: "heads",
      key: "head-13",
      event: "build.ready",
      payload: { head: "head-13" },
    },
    at: 30,
  });
  const draining = (afterStale?.finalizers ?? []).filter((entry) => entry.status === "draining");
  return { head13Token, firstFinId: draining[0]?.id ?? "", lastFinId: draining[1]?.id ?? "" };
}

test("scope.keyed replace-by-key fences head 13, drains LIFO onExit finalizers, archives stale replies, and enforces single-use awakeables", () => {
  using store = new WorkflowStore(":memory:");
  const journal = new ReactionStore(store);
  const run = "keyed-1";
  const { head13Token, firstFinId, lastFinId } = setupSupersededHead(journal, run);
  const { cut } = journal.read(run);

  expect(journal.history(run).entries[0]?.cut).toMatchObject({
    phase: "waiting",
    keyedScopes: { heads: { activeKey: "head-13" } },
  });
  expect(cut.keyedScopes?.heads).toEqual({ activeKey: "head-14", epoch: 2, supersededKeys: ["head-13"] });
  expect(cut.awakeables?.[head13Token]?.status).toBe("cancelled");
  expect(cut.archivedReplies).toMatchObject([{ key: "head-13", event: "build.ready" }]);
  expect(() => answer(journal, run, head13Token, { head: "head-13", at: 25 })).toThrow();

  expect(() =>
    journal.commit(run, REV_AFTER_STALE, { input: { kind: "drainFinalizer", id: firstFinId }, at: 35 }),
  ).toThrow("LIFO");
  journal.commit(run, REV_AFTER_STALE, { input: { kind: "drainFinalizer", id: lastFinId }, at: 35 });
  journal.commit(run, REV_AFTER_FIRST_DRAIN, { input: { kind: "drainFinalizer", id: firstFinId }, at: 36 });
  expect(
    journal
      .read(run)
      .cut.finalizers?.filter((entry) => entry.scopeKey === "head-13")
      .every((e) => e.status === "drained"),
  ).toBe(true);

  const head14Token =
    Object.values(journal.read(run).cut.awakeables ?? {}).find((entry) => entry.status === "pending")
      ?.token ?? "";
  expect(() => answer(journal, run, head14Token, { head: 123, at: 39 })).toThrow();
  const settled = answer(journal, run, head14Token, { head: "head-14", at: 40 });
  expect(settled?.phase).toBe("closed");
  expect(settled?.disposition).toBe("success");
  const previous = journal.read(run).revision;
  expect(answer(journal, run, head14Token, { head: "head-14", at: 41 })).toEqual(settled);
  expect(() => answer(journal, run, head14Token, { head: "other", at: 41 })).toThrow("Conflicting");
  expect(journal.read(run).revision).toBe(previous);
  expect(() =>
    journal.commit(run, journal.read(run).revision, {
      input: {
        kind: "keyed",
        scope: "heads",
        key: "head-15",
        event: "head.changed",
        payload: { head: "head-15" },
      },
      at: 42,
    }),
  ).toThrow("closed");
  expect(replay(journal.history(run)).disposition).toBe("success");
});

test("awakeable expiry past deadlineMs routes to onExpire", () => {
  const source = program({
    name: "awake-expire",
    initial: {},
    reducers: [],
    rules: [
      on({ id: "start", when: "program.started" }, ({ awakeable, stop }) =>
        awakeable("callback.done", { deadlineMs: SHORT_DEADLINE_MS, onExpire: stop("failure") }),
      ),
      on({ id: "done", when: "callback.done" }, ({ stop }) => stop("success")),
    ],
  });
  const objective: CheckObjective = {
    action: "wait",
    timeoutMs: 1000,
    contract: spec({
      scope: "exp",
      limit: 1,
      proof: "callback.done",
      awakeables: { "callback.done": {} },
      effects: {},
    }),
  };
  const plan = compileProgram(source, objective);
  using store = new WorkflowStore(":memory:");
  const journal = new ReactionStore(store);
  const run = "exp-1";
  journal.admit(
    {
      run,
      principal: "host",
      launchKey: "exp-launch",
      binding: { ...baseBinding, realm: { ...baseBinding.realm, run } },
      input: "x",
      version: 1,
      plan,
      objective,
    },
    WALL_CLOCK_START_MS,
  );
  expect(journal.commit(run, 0, { input: { kind: "reduce" }, at: WALL_CLOCK_START_MS })?.phase).toBe(
    "waiting",
  );
  expect(() =>
    journal.commit(run, 1, { input: { kind: "expire" }, at: WALL_CLOCK_BEFORE_EXPIRE_MS }),
  ).toThrow("Deadline");
  const expired = journal.commit(run, 1, { input: { kind: "expire" }, at: WALL_CLOCK_AFTER_EXPIRE_MS });
  expect(expired?.phase).toBe("closed");
  expect(expired?.disposition).toBe("failure");
  // The console finds the runs that wait for an answer in this table.
  expect(
    store.db
      .query<{ status: string }, [string]>("SELECT status FROM reaction_awakeables WHERE run=?")
      .all(run),
  ).toEqual([{ status: "expired" }]);
});

const turns = 256;
const half: number = turns / 2;
const firstVisible: number = turns - half + 1;

function replacement(index: number): Input {
  const key = String(index);
  return { kind: "keyed", scope: "heads", key, event: "head.changed", payload: { head: key } } as const;
}

test("a long service keeps compact entries and fences old keys, stale duplicates and callbacks across restart", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/service.sqlite`;
  const { run } = baseBinding.realm;
  let first = "";
  {
    using store = new WorkflowStore(path);
    const journal = new ReactionStore(store);
    admitPreview(journal, run, true);
    for (let i = 0; i < turns; i += 1) {
      const cut = journal.commit(run, i, { input: replacement(i), at: i + 1 });
      if (i === 0) {
        first = Object.keys(cut?.awakeables ?? {})[0] ?? "";
      }
    }
    const size = store.db.query<{ bytes: number }, [string, number, number]>(
      "SELECT sum(length(entry)) AS bytes FROM reaction_entries WHERE run=? AND seq>? AND seq<=?",
    );
    const earlier = size.get(run, 0, half);
    const later = size.get(run, half, turns);
    if (!(earlier && later)) {
      throw new Error("Missing journal");
    }
    expect(later.bytes).toBeLessThan(earlier.bytes * 2);
  }
  using store = new WorkflowStore(path);
  expect(new Endpoints(store).read(run)).toBeUndefined();
  const journal = new ReactionStore(store);
  expect(causalInspection(store, run)).toMatchObject({
    revision: turns,
    edgesFromRevision: firstVisible,
    missingEvidence: ["build.ready"],
  });
  expect(consoleRead(store.db, new URLSearchParams({ id: run }))).toMatchObject({
    keyed: [{ epoch: turns, superseded: turns - 1 }],
  });
  expect(
    store.db
      .query<{ total: number }, [string]>("SELECT count(*) AS total FROM reaction_awakeables WHERE run=?")
      .get(run),
  ).toEqual({ total: turns });
  expect(() => answer(journal, run, first, { head: "0", at: turns })).toThrow("settled");
  for (const index of [0, 1, 0]) {
    journal.commit(run, journal.read(run).revision, { at: turns, input: replacement(index) });
  }
  const { cut, revision } = journal.read(run);
  expect(revision).toBe(turns + 2);
  expect(cut.keyedScopes?.heads?.activeKey).toBe(String(turns - 1));
  const token = Object.values(cut.awakeables ?? {}).find((wake) => wake.status === "pending")?.token ?? "";
  const settled = answer(journal, run, token, { head: "ready", at: turns + 1 });
  expect(settled?.phase).toBe("closed");
  expect(settled).toEqual(replay(journal.history(run)));
});
