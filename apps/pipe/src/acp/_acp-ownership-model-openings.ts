import fc from "fast-check";
import {
  agentOpArb,
  amidArb,
  anyOpArb,
  callArb,
  stepArb,
  stopArb,
  turnEndArb,
} from "./_acp-ownership-model-arbs.ts";
import { FIRST_STEP, LAST_STEP, LATER_STEP, type ModelOp, type Step } from "./_acp-ownership-model-ops.ts";

/*
 * How a run of the ownership model opens (`acp-ownership-model.service.integration.test.ts`). Any operation may come
 * anywhere in the middle of a run, in any order (`_acp-ownership-model-arbs.ts`); the run opens on what `agy` does
 * and closes on Stops, so that most runs have a launch to ask about and ask about it, and a failure shrinks to the
 * few operations that make it.
 *
 * Some ways a Stop goes wrong need a long set-up that six operations in any order seldom make: a second folder that
 * records the same row, a record changed under a start at work. Each has an opening here that plays the set-up with
 * its own parts drawn at random; the rest of the run is as random as any other. Rows and commands are numbered as
 * they are in a run that begins with the opening.
 *
 * No opening lays a launch to a use `agy` has already answered: within a session an id is one invocation's, and a
 * launch under an answered id is the next use's (`_acp-ownership-agent-ops.ts`). An id used twice with such a launch
 * between is replayed by the named sequences alone.
 */

type Ops = readonly ModelOp[];

function witness(
  step: Step,
  shell: { readonly isStubborn?: boolean; readonly isEarly?: boolean } = {},
): ModelOp {
  const { isStubborn = false, isEarly = false } = shell;
  return { kind: "witness", call: "b", step, isEarly, isStubborn };
}

function background(step: Step): ModelOp {
  return { kind: "background", call: "b", step };
}

function stop(row: number): ModelOp {
  return { kind: "stop", row };
}

const STEPS: readonly Step[] = [FIRST_STEP, LATER_STEP, LAST_STEP];
const LOSE: ModelOp = { kind: "lose" };
const RESUME: ModelOp = { kind: "restart", start: "resume" };
/** The row of the call a run's first prompt is left open on. */
const OPEN_ROW = 0;
/** The task row of call `b`'s first use. */
const TASK_ROW = 1;

/**
 * What `agy` most often does with a call: the hook is asked about it, a shell runs it, and it is left running as the
 * task of the step it was announced at. For the call a prompt is not left open on, it is drawn first.
 */
const leftRunningArb: fc.Arbitrary<Ops> = fc
  .tuple(callArb, stepArb, fc.boolean())
  .map(([call, step, isStubborn]) => {
    const left: ModelOp[] = [
      { kind: "witness", call, step, isEarly: false, isStubborn },
      { kind: "background", call, step },
    ];
    if (call === "other") {
      return [{ kind: "open", call }, ...left];
    }
    return left;
  });

/**
 * A turn ends over the call its prompt was left open on, the hook is asked about the id's next use unseen, and the
 * first use's row is stopped.
 */
const cutOffArb: fc.Arbitrary<Ops> = fc
  .tuple(turnEndArb, stepArb)
  .map(([turnEnd, step]): Ops => [turnEnd, witness(step, { isEarly: true }), stop(OPEN_ROW)]);

/** A command that runs on through the stop signal is stopped, and `agy` then answers its call as failed. */
const stubbornFailedArb: fc.Arbitrary<Ops> = stepArb.map(
  (step): Ops => [witness(step, { isStubborn: true }), stop(0), { kind: "fail", call: "b" }],
);

/** The same command, carried: stopped once, its stop mark gone, and stopped again in the session resumed. */
const markGoneArb: fc.Arbitrary<Ops> = fc
  .tuple(stepArb, fc.constantFrom("lost" as const, "hidden" as const))
  .map(
    ([step, how]): Ops => [
      witness(step, { isStubborn: true }),
      background(step),
      stop(TASK_ROW),
      LOSE,
      { kind: "damage", target: { record: "mark", shell: 0 }, how },
      RESUME,
      stop(TASK_ROW),
    ],
  );

/** A turn ends over a running call, which `agy` answers late as left running. */
const answeredLateArb: fc.Arbitrary<Ops> = fc
  .tuple(stepArb, turnEndArb)
  .map(([step, turnEnd]): Ops => [witness(step), turnEnd, background(step)]);

/** The same, with Desktop's next prompt and the id's next use running at its own step before the late answer. */
const answeredAcrossArb: fc.Arbitrary<Ops> = fc
  .tuple(fc.shuffledSubarray([...STEPS], { minLength: 2 }), turnEndArb)
  .map(
    ([[first = FIRST_STEP, next = first], turnEnd]): Ops => [
      witness(first),
      turnEnd,
      { kind: "prompt" },
      witness(next),
      { kind: "answerPrior", call: "b", step: first },
    ],
  );

/** An open call's own row record cannot be read when `agy` says the call is over. */
const openRowUnreadArb: fc.Arbitrary<Ops> = fc
  .constantFrom<ModelOp>({ kind: "end", call: "b" }, { kind: "fail", call: "b" })
  .map((over): Ops => [{ kind: "damage", target: { record: "row", row: 0 }, how: "refused" }, over]);

/**
 * Two folders of one session record one row id, each with a command of its own; the second's owner record says
 * nothing of whose it is, or cannot be read, when the session is resumed and the row is stopped.
 */
const rivalOwnerArb: fc.Arbitrary<Ops> = fc
  .constantFrom("sessionBlank" as const, "sessionEmpty" as const, "sessionNull" as const, "refused" as const)
  .map(
    (how): Ops => [
      witness(FIRST_STEP),
      background(FIRST_STEP),
      LOSE,
      { kind: "reopen" },
      witness(FIRST_STEP),
      { kind: "duplicate", row: TASK_ROW, shell: 1 },
      LOSE,
      { kind: "damage", target: { record: "owner", folder: 1 }, how },
      RESUME,
      stop(TASK_ROW),
    ],
  );

/** A carried folder's owner record is changed while the start that resumes its session is at work on it. */
const changedAmidArb: fc.Arbitrary<Ops> = fc
  .tuple(stepArb, amidArb, fc.boolean())
  .map(([step, amid, isExited]): Ops => {
    const carried: ModelOp[] = [witness(step), background(step), LOSE];
    if (amid.at === "removal") {
      // A start of another session finds the folder, whose command has exited or not, and may sweep it.
      const exits: ModelOp[] = [];
      if (isExited) {
        exits.push({ kind: "exit", shell: 0 });
      }
      return [...carried, ...exits, { kind: "restart", start: "begin", amid: { ...amid, folder: 0 } }];
    }
    return [...carried, { kind: "restart", start: "resume", amid: { ...amid, folder: 0 } }, stop(TASK_ROW)];
  });

/** The host says nothing readable of the launcher for a moment, or names another process in its place. */
const launcherArb: fc.Arbitrary<Ops> = fc
  .tuple(stepArb, fc.constantFrom("unreadOnce" as const, "replaced" as const))
  .map(([step, becomes]): Ops => [witness(step), { kind: "launcher", becomes }]);

const openingArb: fc.Arbitrary<Ops> = fc.oneof(
  { weight: 6, arbitrary: leftRunningArb },
  { weight: 4, arbitrary: agentOpArb.map((op): Ops => [op]) },
  { weight: 4, arbitrary: cutOffArb },
  { weight: 2, arbitrary: stubbornFailedArb },
  { weight: 2, arbitrary: markGoneArb },
  { weight: 2, arbitrary: answeredLateArb },
  { weight: 2, arbitrary: answeredAcrossArb },
  { weight: 2, arbitrary: openRowUnreadArb },
  { weight: 2, arbitrary: rivalOwnerArb },
  { weight: 3, arbitrary: changedAmidArb },
  { weight: 2, arbitrary: launcherArb },
);

const MAX_OPENINGS = 2;
const MAX_ANY_OPS = 6;
const MAX_STOPS = 3;

/** One run's operations: its openings, then any operations in any order, then Stops. */
const modelOpsArb: fc.Arbitrary<Ops> = fc
  .tuple(
    fc.array(openingArb, { maxLength: MAX_OPENINGS }),
    fc.array(anyOpArb, { maxLength: MAX_ANY_OPS }),
    fc.array(stopArb, { maxLength: MAX_STOPS }),
  )
  .map(([openings, middle, stops]) => [...openings.flat(), ...middle, ...stops]);

export { modelOpsArb };
