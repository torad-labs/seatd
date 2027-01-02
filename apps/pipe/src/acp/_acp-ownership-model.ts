import { loseAgent, openUse, reopenAgent, restartTranslator } from "./_acp-ownership-agent-ops.ts";
import { restartAmid } from "./_acp-ownership-amid.ts";
import { answerPrior, answerUse, nextPrompt } from "./_acp-ownership-answers.ts";
import { launcherBecomes } from "./_acp-ownership-launcher-ops.ts";
import { announceCall, launchAnnounced, witnessLaunch } from "./_acp-ownership-launches.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import { claimLaunch, damageRecord, duplicateRow, repairRecord } from "./_acp-ownership-records.ts";
import { revertRecord, unwrite } from "./_acp-ownership-reverts.ts";
import { collect, type Run } from "./_acp-ownership-run.ts";
import { crashTranslator, exitCommand, pressStop } from "./_acp-ownership-stops.ts";
import { endTurn } from "./_acp-ownership-turns.ts";
import { settled } from "./_acp-ownership-waits.ts";

/*
 * The world of the generated ownership model (`acp-ownership-model.service.integration.test.ts`): one run of
 * operations (`_acp-ownership-model-ops.ts`) through real sessions, translators, hooks, shims, folders, leases and
 * shells (`_acp-ownership-stage.ts`), with what is true of the run kept beside it (`_acp-ownership-run.ts`).
 *
 * A command runs until it is signalled, so the signal that ended it is the kernel's own record, and one that is
 * still running was sent none. The invariants are checked over this in `_acp-ownership-model-checks.ts`.
 */

/** How long a run listens after an operation for what the session says of it on its own. Nothing waits on it. */
const LISTEN_MS = 30;

/** Does one operation, waits for the work of any signal it sent, and listens a moment for what the session says. */
async function applyOp(run: Run, op: ModelOp): Promise<void> {
  run.attributing = undefined;
  run.pressing = undefined;
  if (op.kind === "open") {
    await openUse(run, op.call);
  } else if (op.kind === "witness") {
    await witnessLaunch(run, op);
  } else if (op.kind === "announce") {
    await announceCall(run, op);
  } else if (op.kind === "launch") {
    await launchAnnounced(run);
  } else if (
    op.kind === "background" ||
    op.kind === "end" ||
    op.kind === "fail" ||
    op.kind === "answerPrior"
  ) {
    await applyAnswer(run, op);
  } else if (op.kind === "damage") {
    await damageRecord(run, op);
  } else if (op.kind === "repair") {
    await repairRecord(run, op.fault);
  } else if (op.kind === "claim") {
    await claimLaunch(run, op);
  } else if (op.kind === "duplicate") {
    duplicateRow(run, op);
  } else {
    await applyTransition(run, op);
  }
  await settled(run);
  await Bun.sleep(LISTEN_MS);
}

/** What `agy` answers of a call: its newest use left running, done or failed, or an earlier use answered late. */
async function applyAnswer(
  run: Run,
  op: Extract<ModelOp, { kind: "background" | "end" | "fail" | "answerPrior" }>,
): Promise<void> {
  if (op.kind === "background") {
    await answerUse(run, op.call, op.step);
  } else if (op.kind === "end") {
    await answerUse(run, op.call, "done");
  } else if (op.kind === "fail") {
    await answerUse(run, op.call, "failed");
  } else {
    await answerPrior(run, op.call, op.step);
  }
}

type Transition = Exclude<
  ModelOp["kind"],
  | "open"
  | "witness"
  | "announce"
  | "launch"
  | "background"
  | "end"
  | "fail"
  | "answerPrior"
  | "damage"
  | "repair"
  | "claim"
  | "duplicate"
>;

async function applyTransition(run: Run, op: Extract<ModelOp, { kind: Transition }>): Promise<void> {
  if (op.kind === "turnEnd") {
    await endTurn(run, op.by);
  } else if (op.kind === "prompt") {
    await nextPrompt(run);
  } else if (op.kind === "revert") {
    await revertRecord(run, op);
  } else if (op.kind === "unwritten") {
    await pressStop(run, op.row);
    await unwrite(run, op.kept);
  } else if (op.kind === "launcher") {
    await launcherBecomes(run, op);
  } else if (op.kind === "lose") {
    await loseAgent(run);
  } else if (op.kind === "reopen") {
    await reopenAgent(run);
  } else if (op.kind === "restart" && op.amid !== undefined) {
    await restartAmid(run, op, op.amid);
  } else if (op.kind === "restart") {
    await restartTranslator(run, op.start);
  } else if (op.kind === "stop") {
    await pressStop(run, op.row);
  } else if (op.kind === "exit") {
    await exitCommand(run, op.shell);
  } else {
    await crashTranslator(run, op);
  }
}

/** Does each operation in turn with no invariant checked: a scene made of the model's own operations. */
async function applyEach(run: Run, ops: readonly ModelOp[]): Promise<void> {
  for (const op of ops) {
    await applyOp(run, op);
    collect(run);
    run.step += 1;
  }
}

export { applyEach, applyOp };
