import fc from "fast-check";
import type { StartKind } from "./_acp-ownership-agent.ts";
import type { FaultKind } from "./_acp-ownership-evidence.ts";
import {
  type Amid,
  type Call,
  FIRST_STEP,
  LAST_STEP,
  LATER_STEP,
  type ModelOp,
  type Step,
  type Target,
} from "./_acp-ownership-model-ops.ts";

/*
 * The generators of the ownership model's operations (`_acp-ownership-model-ops.ts`), one operation at a time: any
 * of them may come anywhere in a run (`_acp-ownership-model-openings.ts`).
 */

const MAX_ROW = 4;
const MAX_SHELL = 2;
const MAX_FOLDER = 1;
const MAX_FAULT = 2;

const callArb: fc.Arbitrary<Call> = fc.constantFrom("b", "other");
const stepArb: fc.Arbitrary<Step> = fc.constantFrom(FIRST_STEP, LATER_STEP, LAST_STEP);
const rowArb = fc.nat({ max: MAX_ROW });
const shellArb = fc.nat({ max: MAX_SHELL });
const folderArb = fc.nat({ max: MAX_FOLDER });

/** A fault of a record, of the kinds that record can have. */
function damageOf(target: fc.Arbitrary<Target>, ...kinds: readonly FaultKind[]): fc.Arbitrary<ModelOp> {
  return fc.record({ kind: fc.constant("damage" as const), target, how: fc.constantFrom(...kinds) });
}

const damageArb: fc.Arbitrary<ModelOp> = fc.oneof(
  {
    weight: 3,
    arbitrary: damageOf(
      fc.record({ record: fc.constant("owner" as const), folder: folderArb }),
      "refused",
      "session",
      "sessionEmpty",
      "sessionBlank",
      "sessionNull",
      "bootEmpty",
      "bootNil",
      "bootOnes",
    ),
  },
  {
    weight: 2,
    arbitrary: damageOf(
      fc.record({ record: fc.constant("name" as const), folder: folderArb, of: fc.oneof(callArb, stepArb) }),
      "refused",
      "truncated",
      "ambiguous",
      "hidden",
    ),
  },
  {
    weight: 2,
    arbitrary: damageOf(
      fc.record({ record: fc.constant("rowName" as const), row: rowArb }),
      "refused",
      "truncated",
      "ambiguous",
    ),
  },
  {
    weight: 1,
    arbitrary: damageOf(fc.record({ record: fc.constant("row" as const), row: rowArb }), "refused"),
  },
  {
    weight: 1,
    arbitrary: damageOf(fc.record({ record: fc.constant("arrival" as const), shell: shellArb }), "refused"),
  },
  {
    weight: 2,
    arbitrary: damageOf(
      fc.record({ record: fc.constant("mark" as const), shell: shellArb }),
      "refused",
      "hidden",
      "lost",
    ),
  },
);

const startArb: fc.Arbitrary<StartKind> = fc.constantFrom(
  "begin",
  "resume",
  "succeed",
  "succeedBareResume",
  "succeedEmptyResume",
);

const openArb: fc.Arbitrary<ModelOp> = fc.record({ kind: fc.constant("open" as const), call: callArb });
const witnessArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("witness" as const),
  call: callArb,
  step: stepArb,
  isStubborn: fc.boolean(),
});
const backgroundArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("background" as const),
  call: callArb,
  step: stepArb,
});
const endArb: fc.Arbitrary<ModelOp> = fc.record({ kind: fc.constant("end" as const), call: callArb });
const failArb: fc.Arbitrary<ModelOp> = fc.record({ kind: fc.constant("fail" as const), call: callArb });
const answerPriorArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("answerPrior" as const),
  call: callArb,
  step: fc.oneof(stepArb, fc.constant("done" as const)),
});
const promptArb: fc.Arbitrary<ModelOp> = fc.constant({ kind: "prompt" });
const turnEndArb: fc.Arbitrary<Extract<ModelOp, { kind: "turnEnd" }>> = fc.record({
  kind: fc.constant("turnEnd" as const),
  by: fc.constantFrom("cancel" as const, "itself" as const),
});
const repairArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("repair" as const),
  fault: fc.nat({ max: MAX_FAULT }),
});
const claimArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("claim" as const),
  shell: shellArb,
  isBound: fc.boolean(),
});
const duplicateArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("duplicate" as const),
  row: rowArb,
  shell: shellArb,
});
const loseArb: fc.Arbitrary<ModelOp> = fc.constant({ kind: "lose" });
const reopenArb: fc.Arbitrary<ModelOp> = fc.constant({ kind: "reopen" });
const amidArb: fc.Arbitrary<Amid> = fc.record({
  at: fc.constantFrom("adoption" as const, "removal" as const),
  folder: folderArb,
  how: fc.constantFrom("refused" as const, "session" as const, "lost" as const),
});
/** A start: most often with nothing changed under it. */
const restartArb: fc.Arbitrary<ModelOp> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("restart" as const), start: startArb }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("restart" as const), start: startArb, amid: amidArb }),
  },
);
const stopArb: fc.Arbitrary<ModelOp> = fc.record({ kind: fc.constant("stop" as const), row: rowArb });
const exitArb: fc.Arbitrary<ModelOp> = fc.record({ kind: fc.constant("exit" as const), shell: shellArb });
const crashArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("crash" as const),
  row: rowArb,
  at: fc.constantFrom("beforeSignal" as const, "afterSignal" as const),
});
/** As many records as a Stop writes are told apart: its rows, its launch's marks and a dispute. */
const MAX_KEPT = 8;
const unwrittenArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("unwritten" as const),
  row: rowArb,
  kept: fc.array(fc.constantFrom("undone" as const, "kept" as const, "midway" as const), {
    minLength: 1,
    maxLength: MAX_KEPT,
  }),
});
const launcherArb: fc.Arbitrary<ModelOp> = fc.record({
  kind: fc.constant("launcher" as const),
  becomes: fc.constantFrom("unreadOnce" as const, "replaced" as const),
});

/** What `agy` does on an open connection, one operation at a time. */
const agentOpArb: fc.Arbitrary<ModelOp> = fc.oneof(
  { weight: 4, arbitrary: witnessArb },
  { weight: 3, arbitrary: backgroundArb },
  { weight: 2, arbitrary: openArb },
  { weight: 1, arbitrary: endArb },
  { weight: 1, arbitrary: failArb },
  { weight: 1, arbitrary: answerPriorArb },
);

/** Any operation, in any order. */
const anyOpArb: fc.Arbitrary<ModelOp> = fc.oneof(
  { weight: 3, arbitrary: agentOpArb },
  { weight: 5, arbitrary: damageArb },
  { weight: 1, arbitrary: repairArb },
  { weight: 2, arbitrary: claimArb },
  { weight: 2, arbitrary: duplicateArb },
  { weight: 2, arbitrary: turnEndArb },
  { weight: 2, arbitrary: promptArb },
  { weight: 4, arbitrary: loseArb },
  { weight: 2, arbitrary: reopenArb },
  { weight: 3, arbitrary: restartArb },
  { weight: 3, arbitrary: stopArb },
  { weight: 1, arbitrary: exitArb },
  { weight: 1, arbitrary: crashArb },
  { weight: 2, arbitrary: unwrittenArb },
  { weight: 1, arbitrary: launcherArb },
);

export { agentOpArb, amidArb, anyOpArb, callArb, stepArb, stopArb, turnEndArb };
