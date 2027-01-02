import { isRunning } from "./_acp-launch-witness-scene.ts";
import type { Killer } from "./_acp-owned-processes.ts";
import { startRun } from "./_acp-ownership-agent-ops.ts";
import {
  type EvidenceFile,
  type EvidenceKind,
  evidenceIn,
  type FaultKind,
} from "./_acp-ownership-evidence.ts";
import { applyEach, applyOp } from "./_acp-ownership-model.ts";
import { checked, foldersOf } from "./_acp-ownership-model-checks.ts";
import { LAST_STEP, type ModelOp } from "./_acp-ownership-model-ops.ts";
import { damageFile } from "./_acp-ownership-records.ts";
import type { Run } from "./_acp-ownership-run.ts";
import {
  backgrounded,
  DUPLICATED,
  LEFT,
  LOSE,
  opened,
  restarted,
  stopped,
} from "./_acp-ownership-sequences.ts";
import { onStage } from "./_acp-ownership-stage.ts";
import { settled } from "./_acp-ownership-waits.ts";

/*
 * The scenes of the sweep of evidence faults among competitors (`acp-ownership-rivals.service.integration.test.ts`),
 * each made of the generated model's own operations and left with its connections lost. In each, more than one row
 * has a word to say of one command or one id, so that a record nobody can read may hide the one that competes:
 *
 * - `duplicate`: a row id that two folders of one session record, each bound to a running command of its own;
 * - `claim`: one launch with a row bound to it and, waiting for it, a row of another name;
 * - `reuse`: a call id whose first use has a row bound to its command, used again by a call left running as a task
 *   that has no launch of its own.
 *
 * An entry is one file of one of the scene's folders, as the folder lists it, damaged one way, and one row asked one
 * way. Each entry is played on a scene of its own, as a run of the model, and judged by the model's invariants after
 * every operation: nothing an entry leaves behind is there for the next.
 */

type Rivalry = "duplicate" | "claim" | "reuse";
/** Who is asked: the translator that lost the connections, or one that resumes the session after the damage. */
type Asker = "held" | "resumed";
/** What is done to a record before the Stop: nothing, or one of the faults a damaged record can have. */
type Damage = "intact" | Extract<FaultKind, "refused" | "truncated">;

interface Entry {
  readonly rivalry: Rivalry;
  /** Which of the run's connections the file's folder is of. */
  readonly folder: number;
  /** The file, named so that it means the same file in every making of the scene; empty when nothing is damaged. */
  readonly file: string;
  readonly kind: EvidenceKind;
  readonly damage: Damage;
  /** The row asked, by its place in the run, and what it is. */
  readonly row: number;
  readonly rowIs: string;
  readonly asker: Asker;
}

/** What an entry came to. */
interface Swept {
  readonly entry: Entry;
  /** Every invariant the run broke, each with the operation it was seen after; empty when it broke none. */
  readonly violations: readonly string[];
  /** What the Stop was answered, and which commands had ended by the run's end. */
  readonly said: string;
}

const RIVALRIES: Readonly<Record<Rivalry, readonly ModelOp[]>> = {
  duplicate: DUPLICATED,
  claim: [...LEFT, { kind: "claim", shell: 0, isBound: false }, LOSE],
  reuse: [...LEFT, opened("b"), backgrounded("b", LAST_STEP), LOSE],
};
const DAMAGES: readonly Exclude<Damage, "intact">[] = ["refused", "truncated"];
const ASKERS: readonly Asker[] = ["held", "resumed"];
/** How long a run listens at its end for what the session still says on its own timers. Nothing waits on it. */
const END_LISTEN_MS = 300;

/** The file's name with the ids of this making of the scene replaced by what they are of. */
function nameIn(run: Run, file: EvidenceFile): string {
  const row = run.rows.find((known) => file.within === `rows/${known.id}.json`);
  if (row !== undefined) {
    return `rows/<row ${row.n}>.json`;
  }
  let name = file.within;
  for (const shell of run.shells) {
    if (shell.token !== undefined) {
      name = name.replace(shell.token, `<the launch of command ${shell.n}>`);
    }
  }
  return name;
}

/** The files of every folder of the run, as the folders list them now, each with its folder and its lasting name. */
async function filesOf(run: Run): Promise<readonly Pick<Entry, "folder" | "file" | "kind">[]> {
  const files: Pick<Entry, "folder" | "file" | "kind">[] = [];
  for (const connection of run.connections) {
    for (const file of await evidenceIn(connection.witness.dir)) {
      files.push({ folder: connection.n, file: nameIn(run, file), kind: file.kind });
    }
  }
  return files;
}

/** Every entry of a scene, read from one making of it: each file its folders list, each damage, each row, each asker. */
async function entriesOf(rivalry: Rivalry, host: Killer): Promise<readonly Entry[]> {
  const entries: Entry[] = [];
  await onStage(async (stage) => {
    const run = await startRun(stage, host);
    await applyEach(run, RIVALRIES[rivalry]);
    const files = await filesOf(run);
    for (const asker of ASKERS) {
      for (const row of run.rows) {
        const asked = { rivalry, row: row.n, rowIs: `${row.face} ${row.toolUseId}`, asker };
        entries.push({ ...asked, folder: 0, file: "", kind: "other", damage: "intact" });
        entries.push(...files.flatMap((file) => DAMAGES.map((damage) => ({ ...asked, ...file, damage }))));
      }
    }
  });
  return entries;
}

/** Damages the entry's file in this making of the scene. */
async function damaged(run: Run, entry: Entry): Promise<void> {
  if (entry.damage === "intact") {
    return;
  }
  const dir = run.connections[entry.folder]?.witness.dir ?? "";
  const file = (await evidenceIn(dir)).find((listed) => nameIn(run, listed) === entry.file);
  if (file === undefined) {
    throw new Error(`this making of the scene has no ${entry.file} in folder ${entry.folder}`);
  }
  if (!(await damageFile(run, { path: file.path, how: entry.damage }))) {
    run.notes.push("the record cannot have this damage");
  }
}

/** What the run's last Stop was answered and which commands have ended, in a line. */
function saidOf(run: Run): string {
  const press = run.presses.at(-1);
  const over = run.shells.filter((shell) => !isRunning(shell.child)).map((shell) => `command ${shell.n}`);
  const notes = run.notes.map((note) => `; ${note}`).join("");
  return `${press?.answer ?? "not asked"} (${press?.words ?? ""}); ended: ${over.join(", ") || "nothing"}${notes}`;
}

/**
 * One entry on a scene of its own: the scene is made, the record damaged, a translator resumes the session where the
 * entry says so, and Desktop presses Stop on the row. Every invariant is checked after each of these and once more
 * at the end, as in any run of the model.
 */
async function sweptOver(entry: Entry, host: Killer): Promise<Swept> {
  const violations: string[] = [];
  let said = "";
  await onStage(async (stage) => {
    const run = await startRun(stage, host);
    let before = await foldersOf(run);
    const done = async (during: string, act: () => Promise<void>): Promise<void> => {
      await act();
      const looked = await checked(run, before);
      for (const found of looked.found) {
        violations.push(`${found.invariant}: ${found.subject} (after the ${during})`);
      }
      before = looked.seen;
      run.step += 1;
    };
    for (const op of RIVALRIES[entry.rivalry]) {
      await done(`scene's ${op.kind}`, () => applyOp(run, op));
    }
    await done("damage", async () => {
      run.pressing = undefined;
      await damaged(run, entry);
    });
    if (entry.asker === "resumed") {
      await done("resume", () => applyOp(run, restarted("resume")));
    }
    await done("stop", () => applyOp(run, stopped(entry.row)));
    said = saidOf(run);
    await done("end", async () => {
      run.pressing = undefined;
      await settled(run);
      await Bun.sleep(END_LISTEN_MS);
      await settled(run);
    });
  });
  return { entry, violations: [...new Set(violations)], said };
}

export type { Asker, Entry, Rivalry, Swept };
export { entriesOf, sweptOver };
