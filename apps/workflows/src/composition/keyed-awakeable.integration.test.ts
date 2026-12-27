import { expect, test } from "bun:test";
import { scope } from "@seatd/workflow/capabilities";
import { type CheckObjective, on, program, type ReactionPlan, reduce, spec } from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../run/reactions.policy.ts";

const TIMEOUT_MS = 10_000;
const AWAKE_DEADLINE_MS = 500;
const WALL_CLOCK_START_MS = 1_700_000_000_000;
const WALL_CLOCK_BEFORE_EXPIRE_MS = 1_700_000_000_050;
const WALL_CLOCK_AFTER_EXPIRE_MS = 1_700_000_000_150;
const SHORT_DEADLINE_MS = 100;
const REV_AFTER_STALE = 3;
const REV_AFTER_FIRST_DRAIN = 4;

const baseBinding = {
  launch: "keyed-launch",
  realm: { run: "keyed-1", id: "root", revision: 1 },
  child: "keyed-worker",
  generation: 1,
} as const;

function buildKeyedPreview(): { readonly plan: ReactionPlan; readonly objective: CheckObjective } {
  const source = program({
    name: "preview-keyed",
    scopes: [
      scope.keyed("heads", {
        keyField: "head",
        policy: "replace-by-key",
        events: ["head.changed", "build.ready"],
      }),
    ],
    initial: { head: "" },
    reducers: [reduce({ id: "set-head", when: "head.changed" }, { head: "head" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("watch", {})),
      on({ id: "on-head", when: "head.changed" }, ({ awakeable, stop, onExit }) =>
        awakeable("build.ready", {
          deadlineMs: AWAKE_DEADLINE_MS,
          onExpire: stop("failure"),
          onExit: [
            onExit("release.lock", { reads: { head: "head" } }),
            onExit("stop.server", { reads: { head: "head" } }),
          ],
        }),
      ),
      on({ id: "on-ready", when: "build.ready" }, ({ stop }) => stop("success")),
      on({ id: "on-watched", when: "watched" }, ({ stop }) => stop("failure")),
    ],
  });
  const objective: CheckObjective = {
    action: "watch",
    timeoutMs: TIMEOUT_MS,
    contract: spec({
      scope: "preview",
      limit: 4,
      proof: "build.ready",
      emits: { "head.changed": { head: "string" } },
      awakeables: { "build.ready": { head: "string" } },
      effects: { watch: { input: {}, outcomes: { watched: {} } } },
    }),
  };
  return { plan: compileProgram(source, objective), objective };
}

function setupSupersededHead(
  journal: ReturnType<typeof reactions>,
  run: string,
): {
  readonly head13Token: string;
  readonly firstFinId: string;
  readonly lastFinId: string;
} {
  const { plan, objective } = buildKeyedPreview();
  journal.admit(
    {
      run,
      principal: "host",
      launchKey: "keyed-launch",
      binding: baseBinding,
      input: "repo",
      version: 1,
      plan,
      objective,
    },
    0,
  );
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
  const journal = reactions(store);
  const run = "keyed-1";
  const { head13Token, firstFinId, lastFinId } = setupSupersededHead(journal, run);
  const { cut } = journal.read(run);

  expect(cut.keyedScopes?.heads).toEqual({ activeKey: "head-14", epoch: 2, supersededKeys: ["head-13"] });
  expect(cut.awakeables?.[head13Token]?.status).toBe("cancelled");
  expect(cut.archivedReplies).toMatchObject([{ key: "head-13", event: "build.ready" }]);
  expect(() => journal.resolveAwakeable(head13Token, { head: "head-13" }, { at: 25 })).toThrow();

  expect(() =>
    journal.commit(run, REV_AFTER_STALE, { input: { kind: "drainFinalizer", id: firstFinId }, at: 35 }),
  ).toThrow("LIFO");
  journal.commit(run, REV_AFTER_STALE, { input: { kind: "drainFinalizer", id: lastFinId }, at: 35 });
  journal.commit(run, REV_AFTER_FIRST_DRAIN, { input: { kind: "drainFinalizer", id: firstFinId }, at: 36 });
  expect(
    journal
      .finalizers(run)
      .filter((entry) => entry.scopeKey === "head-13")
      .every((e) => e.status === "drained"),
  ).toBe(true);

  const head14Token =
    Object.values(journal.read(run).cut.awakeables ?? {}).find((entry) => entry.status === "pending")
      ?.token ?? "";
  expect(() => journal.resolveAwakeable(head14Token, { head: 123 }, { at: 39 })).toThrow();
  const settled = journal.resolveAwakeable(head14Token, { head: "head-14" }, { at: 40 });
  expect(settled?.phase).toBe("closed");
  expect(settled?.disposition).toBe("success");
  const previous = journal.read(run).revision;
  expect(journal.resolveAwakeable(head14Token, { head: "head-14" }, { at: 41 })).toEqual(settled);
  expect(() => journal.resolveAwakeable(head14Token, { head: "other" }, { at: 41 })).toThrow("Conflicting");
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
  const journal = reactions(store);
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
  expect(journal.awakeables(run)[0]?.status).toBe("expired");
});
