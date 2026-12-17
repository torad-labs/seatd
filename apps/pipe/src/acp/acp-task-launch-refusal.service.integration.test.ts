import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, run, SERVE, taken } from "./_acp-carried-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  isProcessRunning,
  type Launched,
  ownLaunched,
  recorded,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import {
  beginCommand,
  rowsOf,
  type Scene,
  STEP_D,
  sceneOf,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * A launch its own connection found to be nobody's stays nobody's for the translator that resumes the session,
 * wherever the first translator ended once it had found so. An invocation bound to a launch has its rows recorded as
 * bound to it; when what the witness records under its names can no longer be one launch of it alone, the connection
 * refuses the launch and records each of those rows again, one after another, as bound to none
 * (`acp-task-launch.service.ts`). The translator is ended here before the first of those rows is recorded again,
 * between them, and after the last; in each a Stop of every row is refused by the translator that takes the folder
 * over, and the command runs on.
 *
 * Two refusals: the two rows of one command, its call's and its task's, when a second call's hook announces the same
 * task name; and a command's row beside the row of a second call under whose id the same launch comes to be recorded
 * as well. With the real drawer, witnesses, hook, shims, leases, a real shell and the host's own process reads. The
 * one thing put in place of the real is the translator's end: from a row on, nothing more of it is written.
 */

afterAll(endOwned);

const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const CALL = "call-a";
const OTHER_CALL = "call-other";
/** The task `agy` makes of a call the hook is asked about at the scene's step. */
const TASK = taskName(STEP);
const PATH_VARIABLE = "PATH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const OWNER_ONLY = "600";
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const AMBIGUOUS = { outcome: "ambiguous" } as const;
/** The Stop was answered on its own connection: the row is of no launch. */
const REFUSED = "conflict";
/** The translator ended in the Stop, before it was answered. */
const ENDED = "the translator ended";
/** Each case asks the real hook, starts a real shell and waits out a signal that must not come. */
const TEST_MS = 30_000;

/** The translator ended: nothing it was about to write is written. */
class TranslatorEnded extends Error {}

/** A connection's witness as the drawer is given it, and the translator's end among the rows it records. */
interface Ending {
  readonly witness: LaunchWitness;
  /**
   * The translator ends once it has recorded `rows` more rows: the next is not written, nor anything after. It does
   * not end when none is given.
   */
  endAfter(rows: number | undefined): void;
}

function endingOf(witness: LaunchWitness): Ending {
  let left: number | undefined;
  return {
    witness: {
      ...witness,
      noteRow: (row: WitnessedRow): void => {
        if (left === 0) {
          throw new TranslatorEnded("the translator ended before this row was recorded");
        }
        if (left !== undefined) {
          left -= 1;
        }
        witness.noteRow?.(row);
      },
    },
    endAfter: (rows: number | undefined): void => {
      left = rows;
    },
  };
}

/** The call run as `agy` runs it: the hook is asked, then a real shell is started through the connection's shim. */
async function launched(witness: LaunchWitness, started: End[], callId: string): Promise<Launched> {
  const line = await announcedCommand(witness, commandCall(callId, SERVE));
  const shell = Bun.spawn(["bash", "-c", line], {
    env: {
      ...Bun.env,
      [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
      [CONVERSATION_VARIABLE]: CONVERSATION,
    },
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  started.push(ownLaunched(shell, true));
  await waitReady(shell);
  await recorded(witness, callId);
  return shell;
}

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Scene, toolUseId: string): string {
  const [row] = rowsOf(scene, toolUseId);
  if (row === undefined) {
    throw new Error(`no row was shown for ${toolUseId}`);
  }
  return row;
}

/** What Desktop's Stop on a row is told of the row's launch, on its own connection. */
function launchToldOf(scene: Scene, row: string): unknown {
  const target = scene.drawer.taskToStop(row);
  if (target.kind !== "command") {
    throw new Error(`the row ${row} is no command's`);
  }
  return target.launch;
}

/** What the folder's record of a row says of its launch. */
async function recordedLaunchOf(witness: LaunchWitness, row: string): Promise<unknown> {
  const record: unknown = JSON.parse(await Bun.file(`${witness.dir}/rows/${row}.json`).text());
  if (typeof record !== "object" || record === null || !("launch" in record)) {
    return undefined;
  }
  return record.launch;
}

/** The record a witness's folder keeps of the launches announced with a call's id. */
function idRecordOf(witness: LaunchWitness, callId: string): string {
  return `${witness.dir}/names/call.${new Bun.CryptoHasher("sha256").update(callId).digest("hex")}`;
}

/** A command bound to its launch on a connection still open, and what then makes the launch nobody's there. */
interface Refusal {
  /** Every row that was shown, the ones recorded again by the refusal in the order it records them. */
  readonly rows: readonly string[];
  /** The rows recorded as bound to the launch until the refusal. */
  readonly bound: readonly string[];
  /** Desktop's Stop on the row that finds the launch nobody's: what the row's launch is then told as. */
  refuse(): unknown;
}

/** What became of the Stop that found the launch nobody's: what it was answered, or that the translator ended in it. */
function refusedOf(refusal: Refusal): unknown {
  try {
    return refusal.refuse();
  } catch (error: unknown) {
    if (error instanceof TranslatorEnded) {
      return ENDED;
    }
    throw error;
  }
}

/**
 * One command left running as a task: its call's row and its task's row are both bound to its launch. A second
 * call's hook then announces the very same task name, as `agy` names two calls' tasks alike: which launch the task
 * is, nothing says any more, and a Stop of the task's row finds so.
 */
async function taskNamedTwice(scene: Scene, at: { readonly witness: LaunchWitness }): Promise<Refusal> {
  beginCommand(scene, { id: CALL, step: STEP, command: SERVE, isAnnounced: false });
  tellTask(scene, { step: STEP });
  const callRow = rowOf(scene, CALL);
  const taskRow = rowOf(scene, TASK);
  await announcedCommand(at.witness, commandCall(OTHER_CALL, SERVE));
  return {
    rows: [callRow, taskRow],
    bound: [callRow, taskRow],
    refuse: (): unknown => launchToldOf(scene, taskRow),
  };
}

/**
 * One command whose call's row is bound to its launch, and the row of a second call that waits for a launch of its
 * own. The same launch is then recorded under the second call's id as well, as no hook of this build records one:
 * a launch recorded for two invocations is neither's, and a Stop of the second call's row finds so. That row is
 * recorded again first, and the first call's after it.
 */
async function launchUnderTwoCalls(
  scene: Scene,
  at: { readonly witness: LaunchWitness; readonly token: string },
): Promise<Refusal> {
  beginCommand(scene, { id: CALL, step: STEP, command: SERVE, isAnnounced: false });
  beginCommand(scene, { id: OTHER_CALL, step: STEP_D, command: SERVE, isAnnounced: false });
  const holderRow = rowOf(scene, CALL);
  const otherRow = rowOf(scene, OTHER_CALL);
  const record = idRecordOf(at.witness, OTHER_CALL);
  await Bun.write(record, `${at.token} ${CALL} ${TASK} ${OTHER_CALL}\n`);
  run("chmod", OWNER_ONLY, record);
  return {
    rows: [otherRow, holderRow],
    bound: [holderRow],
    refuse: (): unknown => launchToldOf(scene, otherRow),
  };
}

/** What makes the launch nobody's on its connection, and where among the rows recorded again the translator ends. */
interface Ended {
  readonly dispute: string;
  disputed(scene: Scene, at: { readonly witness: LaunchWitness; readonly token: string }): Promise<Refusal>;
  readonly ended: string;
  /** The rows recorded again before the translator ends; none when it does not end among them. */
  readonly after: number | undefined;
  /** What became of the Stop on its own connection. */
  readonly stop: string;
}

const TASK_NAMED_TWICE: Pick<Ended, "dispute" | "disputed"> = {
  dispute: "its task named by a second launch",
  disputed: taskNamedTwice,
};
const UNDER_TWO_CALLS: Pick<Ended, "dispute" | "disputed"> = {
  dispute: "its launch recorded under a second call's id",
  disputed: launchUnderTwoCalls,
};

const ENDS: readonly Ended[] = [
  { ...TASK_NAMED_TWICE, ended: "before any row is recorded again", after: 0, stop: ENDED },
  { ...TASK_NAMED_TWICE, ended: "between its call's row and its task's", after: 1, stop: ENDED },
  { ...TASK_NAMED_TWICE, ended: "after both rows", after: undefined, stop: REFUSED },
  { ...UNDER_TWO_CALLS, ended: "before its own row is recorded again", after: 1, stop: ENDED },
  { ...UNDER_TWO_CALLS, ended: "after both rows", after: undefined, stop: REFUSED },
];

test.each(ENDS)(
  "a launch refused on its own connection, $dispute, stays nobody's when the translator ends $ended: the one that resumes refuses a Stop of each row, and the command runs on",
  async ({ disputed, after, stop }) => {
    await inCarriedWorld(async (world) => {
      const started: End[] = [];
      try {
        const first = world.translator({ session: SESSION });
        const witness = first.connect();
        const ending = endingOf(witness);
        const scene = sceneOf({
          bindings: launchBindingsOf(ending.witness, (): void => undefined),
          generation: witness.generation,
        });
        const shell = await launched(witness, started, CALL);
        const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(CALL);
        if (token === undefined || token === "ambiguous" || token === "unreadable") {
          throw new Error("the call's launch was not recorded");
        }
        const refusal = await disputed(scene, { witness, token });
        for (const row of refusal.bound) {
          expect(await recordedLaunchOf(witness, row)).toBe(token);
        }

        ending.endAfter(after);
        expect(refusedOf(refusal)).toBe(stop);
        first.witnesses.closeAll();

        const next = world.translator({ session: SESSION });
        const [shown] = refusal.rows;
        await taken(next, ASKED, shown ?? "");
        for (const row of refusal.rows) {
          expect(await next.witnesses.carried.stop(row)).toEqual(AMBIGUOUS);
        }
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  TEST_MS,
);
