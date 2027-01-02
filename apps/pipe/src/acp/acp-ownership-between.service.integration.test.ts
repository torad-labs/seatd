import { afterAll, expect, test } from "bun:test";
import { isRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { startRun } from "./_acp-ownership-agent-ops.ts";
import type { StageTranslator } from "./_acp-ownership-desk.ts";
import { applyEach } from "./_acp-ownership-model.ts";
import type { Run } from "./_acp-ownership-run.ts";
import { DUPLICATED_OPEN, LOSE } from "./_acp-ownership-sequences.ts";
import { onStage, type Stage } from "./_acp-ownership-stage.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * A row id two folders record, asked between the batches of a take-over: the one named sequence the generated model
 * has no operation for, a Stop pressed while a take-over is still under way. Two folders of one session record one
 * row id, each bound to a real command of its own. The later folder also holds a great many other rows, so a
 * translator that resumes the session has adopted the earlier folder many turns before it has read the later one.
 * Desktop's Stop does not wait for the take-over, so the row is asked about again and again until the take-over
 * settles: at no point is one folder's word for the row proof that no other folder records it.
 */

afterAll(endOwned);
afterAll(sayWaits);

/** Rows enough in the later folder that reading them takes many turns of the take-over. */
const FILLERS = 2500;
/** How often a take-over is asked for: a lease just given back may be refused for a moment. */
const ASKS = 10;
const ASK_PAUSE_MS = 20;
/** Long enough for a signal that was sent to have ended its command. */
const SETTLE_MS = 400;
const TEST_MS = 120_000;

function turn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** The duplicated row's scene, the later folder filled, and both connections lost: the row's id. */
async function duplicatedAcrossBatches(stage: Stage): Promise<{ readonly run: Run; readonly rowId: string }> {
  const run = await startRun(stage, process);
  // The second connection stays open while its folder is filled.
  await applyEach(run, DUPLICATED_OPEN);
  const [, later] = run.connections;
  const [, row] = run.rows;
  if (later === undefined || row === undefined || run.shells.length !== 2 || !run.contested.has(row.id)) {
    throw new Error("the duplicated row's scene could not be made");
  }
  for (let filler = 0; filler < FILLERS; filler += 1) {
    later.witness.noteRow?.({
      rowId: `acp-task-filler-${filler}`,
      toolUseId: `filler-${filler}`,
      launchName: `filler-${filler}`,
      launch: undefined,
      taskType: "local_bash",
      isBackgrounded: true,
      description: "a row that only fills the folder",
    });
  }
  await applyEach(run, [LOSE]);
  return { run, rowId: row.id };
}

/** Presses Stop on the row, turn after turn, for as long as a take-over is under way: what each was answered. */
async function pressedMeanwhile(translator: StageTranslator, rowId: string): Promise<readonly string[]> {
  const { carried } = translator.witnesses;
  const outcomes: string[] = [];
  for (let asks = 0; asks < ASKS && carried.rows().length === 0; asks += 1) {
    const taking = translator.witnesses.takeOver(translator.asked);
    const settled = taking.taken.then((): string => "settled");
    let came = "a turn";
    while (came !== "settled") {
      outcomes.push((await carried.stop(rowId))?.outcome ?? "no such row");
      came = await Promise.race([settled, turn().then((): string => "a turn")]);
    }
    await settled;
    await taking.swept;
    await Bun.sleep(ASK_PAUSE_MS);
  }
  return outcomes;
}

test(
  "a Stop pressed while a take-over has read only one of the two folders that record its row signals neither command",
  async () => {
    await onStage(async (stage) => {
      const { run, rowId } = await duplicatedAcrossBatches(stage);
      const translator = stage.startedFrom(
        stage.argvOf("resume", { session: run.chain, earlier: run.chain }),
      );
      const outcomes = await pressedMeanwhile(translator, rowId);
      await Bun.sleep(SETTLE_MS);
      expect({
        wasPressedMeanwhile: outcomes.length > 0,
        stopped: outcomes.filter((outcome) => outcome === "stopped").length,
        running: run.shells.map((shell) => isRunning(shell.child)),
      }).toEqual({ wasPressedMeanwhile: true, stopped: 0, running: [true, true] });
    });
  },
  TEST_MS,
);

test(
  "once the take-over has settled, the row two folders record is refused as nobody's and both commands run on",
  async () => {
    await onStage(async (stage) => {
      const { run, rowId } = await duplicatedAcrossBatches(stage);
      const translator = stage.startedFrom(
        stage.argvOf("resume", { session: run.chain, earlier: run.chain }),
      );
      await stage.takenOver(translator);
      const answer = await translator.witnesses.carried.stop(rowId);
      await Bun.sleep(SETTLE_MS);
      expect({
        outcome: answer?.outcome,
        running: run.shells.map((shell) => isRunning(shell.child)),
      }).toEqual({
        outcome: "ambiguous",
        running: [true, true],
      });
    });
  },
  TEST_MS,
);
