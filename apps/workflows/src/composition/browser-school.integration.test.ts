import { expect, test } from "bun:test";
import type { CheckObjective, Fields, ReactionPlan } from "@seatd/workflow/program";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { type Admission, type Cut, type Receipt, replay } from "../run/reactions.policy.ts";
import { buildBrowserSchool } from "./_browser-school.ts";

const binding = {
  launch: "school-launch",
  realm: { run: "school-1", id: "root", revision: 1 },
  child: "school-worker",
  generation: 1,
} as const;

interface CampaignTrace {
  readonly warmupCut: Cut;
  readonly dupRevisionDelta: number;
  readonly choosingCut: Cut;
  readonly afterSelectAction: string | undefined;
  readonly w2MonitorKind: string | undefined;
  readonly afterW2: Cut;
  readonly afterW3: Cut;
  readonly finalCut: Cut;
  readonly dispatches: readonly string[];
  readonly replayed: Cut;
}

interface DeliverOptions {
  readonly fields: Fields;
  readonly app: string;
}

function createDriver(
  journal: ReturnType<typeof reactions>,
  run: string,
): {
  readonly dispatches: string[];
  stepReduce(): Cut;
  deliver(outcome: string, options: DeliverOptions): { readonly cut: Cut; readonly receipt: Receipt };
  nextTick(): number;
} {
  let tick = 1;
  const dispatches: string[] = [];
  const nextTick = (): number => {
    tick += 1;
    return tick;
  };
  const stepReduce = (): Cut => {
    const next = journal.commit(run, journal.read(run).revision, {
      input: { kind: "reduce" },
      at: nextTick(),
    });
    if (!next) {
      throw new Error("Expected reduce commit");
    }
    return next;
  };
  const deliver = (
    outcome: string,
    options: DeliverOptions,
  ): { readonly cut: Cut; readonly receipt: Receipt } => {
    const current = journal.read(run);
    const req = current.cut.request;
    if (!req) {
      throw new Error(`Expected pending request before ${outcome}`);
    }
    dispatches.push(req.action);
    journal.commit(run, current.revision, { input: { kind: "dispatch", binding }, at: nextTick() });
    const receipt: Receipt = { request: req, application: options.app, outcome, fields: options.fields };
    journal.commit(run, current.revision + 1, { input: { kind: "receipt", receipt }, at: nextTick() });
    return { cut: stepReduce(), receipt };
  };
  return { dispatches, stepReduce, deliver, nextTick };
}

function runExamRounds(driver: ReturnType<typeof createDriver>): {
  readonly w2MonitorKind: string | undefined;
  readonly afterW2: Cut;
  readonly afterW3: Cut;
  readonly finalCut: Cut;
} {
  driver.deliver("practice.completed", { fields: { ref: "p:w2" }, app: "practice:1" });
  const examW2 = driver.deliver("checkpoint.published", {
    fields: { checkpoint: "w2" },
    app: "learn:w2",
  }).cut;
  const afterW2 = driver.deliver("exam.reported", {
    fields: {
      checkpoint: "w2",
      clean: 79,
      damaged: 0,
      transfer: [
        { student: 52, reference: 50 },
        { student: 55, reference: 50 },
      ],
    },
    app: "exam:w2",
  }).cut;

  driver.deliver("practice.completed", { fields: { ref: "p:w3" }, app: "practice:2" });
  driver.deliver("checkpoint.published", { fields: { checkpoint: "w3" }, app: "learn:w3" });
  const afterW3 = driver.deliver("exam.reported", {
    fields: {
      checkpoint: "w3",
      clean: 93,
      damaged: 0,
      transfer: [
        { student: 54, reference: 50 },
        { student: 57, reference: 50 },
      ],
    },
    app: "exam:w3",
  }).cut;

  driver.deliver("practice.completed", { fields: { ref: "p:w4" }, app: "practice:3" });
  driver.deliver("checkpoint.published", { fields: { checkpoint: "w4" }, app: "learn:w4" });
  const finalCut = driver.deliver("exam.reported", {
    fields: {
      checkpoint: "w4",
      clean: 94,
      damaged: 0,
      transfer: [
        { student: 63, reference: 50 },
        { student: 61, reference: 50 },
      ],
    },
    app: "exam:w4",
  }).cut;
  return { w2MonitorKind: examW2.monitors?.["examiner-gate"]?.kind, afterW2, afterW3, finalCut };
}

function runSchoolCampaign(plan: ReactionPlan, objective: CheckObjective): CampaignTrace {
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  const run = "school-1";
  const admission: Admission = {
    run,
    principal: "host",
    launchKey: "school-launch",
    binding,
    input: "curriculum-v1",
    version: 1,
    plan,
    objective,
  };
  journal.admit(admission, 0);
  const driver = createDriver(journal, run);

  driver.stepReduce();
  driver.deliver("episode.finished", { fields: { verdict: "clean" }, app: "ep:0" });
  driver.deliver("episode.finished", { fields: { verdict: "wrong" }, app: "ep:1" });
  const third = driver.deliver("episode.finished", { fields: { verdict: "clean" }, app: "ep:2" });

  const beforeDup = journal.read(run).revision;
  journal.commit(run, beforeDup, {
    input: { kind: "receipt", receipt: third.receipt },
    at: driver.nextTick(),
  });
  const dupRevisionDelta = journal.read(run).revision - beforeDup;

  const choosingCut = driver.deliver("student.ready", { fields: { checkpoint: "w1" }, app: "seed:w1" }).cut;
  const menu = choosingCut.choice;
  if (!menu) {
    throw new Error("Expected policy menu");
  }
  const afterSelect = journal.commit(run, journal.read(run).revision, {
    input: {
      kind: "select",
      actor: "student",
      selection: {
        run,
        decision: menu.decision,
        revision: menu.revision,
        checkpoint: menu.checkpoint,
        option: "practice",
      },
    },
    at: driver.nextTick(),
  });
  const rounds = runExamRounds(driver);
  return {
    warmupCut: third.cut,
    dupRevisionDelta,
    choosingCut,
    afterSelectAction: afterSelect?.request?.action,
    ...rounds,
    dispatches: driver.dispatches,
    replayed: replay(journal.history(run)),
  };
}

test("Browser School runs end-to-end on unified v2 with reversed rule equivalence and zero-dispatch replay", () => {
  const forward = buildBrowserSchool({ isReversed: false });
  const reversed = buildBrowserSchool({ isReversed: true });
  expect(reversed.plan).toEqual(forward.plan);

  const runA = runSchoolCampaign(forward.plan, forward.objective);
  const runB = runSchoolCampaign(reversed.plan, reversed.objective);

  expect(runA.warmupCut.values?.labels).toEqual([1, 0, 1]);
  expect(runA.warmupCut.values?.clean).toBe(2);
  expect(runA.warmupCut.request?.action).toBe("trainer.seed");
  expect(runA.dupRevisionDelta).toBe(0);
  expect(runA.choosingCut.phase).toBe("choosing");
  expect(runA.choosingCut.choice?.options).toEqual(["practice", "halt"]);
  expect(runA.afterSelectAction).toBe("builder.attach");
  expect(runA.w2MonitorKind).toBe("hot");
  expect(runA.afterW2.monitors?.["examiner-gate"]?.state).toBe("continue");
  expect(runA.afterW3.request?.action).toBe("builder.attach");
  expect(runA.afterW3.monitors?.["examiner-gate"]?.state).toBe("continue");
  expect(runA.finalCut.phase).toBe("closed");
  expect(runA.finalCut.disposition).toBe("success");
  expect(runA.finalCut.monitors?.["examiner-gate"]).toMatchObject({ state: "passed", kind: "cold" });
  expect(runA.replayed).toEqual(runA.finalCut);
  expect(runB.finalCut).toEqual(runA.finalCut);
  expect(runB.dispatches).toEqual(runA.dispatches);
});
