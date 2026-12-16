import { afterAll, expect, test } from "bun:test";
import { namesUnder, run as ranToItsEnd } from "./_acp-carried-scene.ts";
import { errorOf } from "./_acp-launch-reuse-scene.ts";
import { isRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { startRun } from "./_acp-ownership-agent-ops.ts";
import { applyEach } from "./_acp-ownership-model.ts";
import { backgrounded, LOSE, witnessed } from "./_acp-ownership-sequences.ts";
import { onStage, type Stage } from "./_acp-ownership-stage.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * A row that a take-over listed and then could not read, asked of Desktop's Stop: through real sessions, translators,
 * hooks, shims, folders, leases and a real shell (`_acp-ownership-stage.ts`). A command is backgrounded, its `agy` is
 * lost, and a translator that resumes the session takes its folder over. The stage's gate puts a change at the turn
 * after the take-over listed the folder's rows and before it read any.
 *
 * A row that was listed and is not there to read was shown to Desktop by the translator that recorded it, and nothing
 * says it ended. It is held by its id as a row whose state is not known: Desktop's Stop of it is refused as one that
 * could not be verified, and nothing is signalled. It is never a task that is not running.
 */

afterAll(endOwned);
afterAll(sayWaits);

/** Long enough for a signal that was sent to have ended its command. */
const SETTLE_MS = 400;
const TEST_MS = 120_000;
/** The step `agy` runs the command's call at, which names its task. */
const STEP = 7;

/** What came of the command's row once a translator that resumed its session had taken its folder over, and of its Stop. */
interface Resumed {
  /** The command's folder, and the command itself. */
  readonly dir: string;
  readonly child: Launched;
  /** What was so before Stop was pressed, and what the Stop was answered. */
  readonly came: {
    /** The take-over came to the gate: the change was made where it is meant to fall. */
    readonly isGated: boolean;
    /** The translator holds a row under the command's id. */
    readonly isHeld: boolean;
    /** Desktop is listed a task under the command's id. */
    readonly isListed: boolean;
    /** How often the take-over said it could not read every row. */
    readonly saidUnresolved: number;
    readonly answer: unknown;
  };
}

/**
 * A command backgrounded on a connection that is then lost, the session resumed, and Desktop's Stop pressed on the
 * command's row. `change` is given the row's record, and runs once: after the take-over listed the folder's rows and
 * before it read them.
 */
async function resumedOver(stage: Stage, change: (record: string) => void): Promise<Resumed> {
  const run = await startRun(stage, process);
  await applyEach(run, [witnessed("b", STEP), backgrounded("b", STEP), LOSE]);
  const dir = run.connections[0]?.witness.dir;
  const rowId = run.rows[1]?.id;
  const [shell] = run.shells;
  if (dir === undefined || rowId === undefined || shell === undefined) {
    throw new Error("the backgrounded command's scene could not be made");
  }
  const translator = stage.startedFrom(stage.argvOf("resume", { session: run.chain, earlier: run.chain }));
  await stage.freed();
  let isGated = false;
  const withdraw = stage.gate(dir, {
    nth: 1,
    change: (): void => {
      isGated = true;
      change(`${dir}/rows/${rowId}.json`);
    },
  });
  await stage.takenOver(translator);
  withdraw?.();
  const { carried } = translator.witnesses;
  const isHeld = carried.rowOf(rowId) !== undefined;
  const isListed = carried.listed().some((listed) => listed.taskId === rowId);
  const saidUnresolved = translator.lines.filter((line) => line.includes("kept as unresolved")).length;
  const desk = await stage.deskOn(translator);
  const answer = errorOf(await desk.stop(rowId, "stop-of-the-row"));
  return { dir, child: shell.child, came: { isGated, isHeld, isListed, saidUnresolved, answer } };
}

test(
  "a row whose record is moved away after a take-over listed its folder and before it read the row is held as unresolved: Desktop's Stop of it is refused as unverified, never as no running task, nothing is signalled, and its command runs on",
  async () => {
    await onStage(async (stage) => {
      const { dir, child, came } = await resumedOver(stage, (record) =>
        ranToItsEnd("mv", record, `${stage.root}/row.aside`),
      );
      expect(came).toEqual({
        isGated: true,
        isHeld: true,
        isListed: true,
        saidUnresolved: 1,
        answer: {
          subtype: "error",
          error: expect.stringContaining(
            "could not verify which processes are this command's, so nothing was stopped",
          ),
        },
      });
      await Bun.sleep(SETTLE_MS);
      expect(isRunning(child)).toBe(true);
      expect((await namesUnder(dir)).filter((name) => name.startsWith("signalled/"))).toEqual([]);
    });
  },
  TEST_MS,
);

test(
  "a row whose record is still there when the take-over reads it is taken over whole: Desktop's Stop of it ends its command",
  async () => {
    await onStage(async (stage) => {
      const { child, came } = await resumedOver(stage, (): void => undefined);
      expect(came).toEqual({
        isGated: true,
        isHeld: true,
        isListed: true,
        saidUnresolved: 0,
        answer: { subtype: "success", error: undefined },
      });
      await child.exited;
      expect(isRunning(child)).toBe(false);
    });
  },
  TEST_MS,
);
