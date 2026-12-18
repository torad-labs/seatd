import { isRunning } from "./_acp-launch-witness-scene.ts";
import type { Killer } from "./_acp-owned-processes.ts";
import { startRun } from "./_acp-ownership-agent-ops.ts";
import {
  type EvidenceFile,
  type EvidenceKind,
  evidenceIn,
  type FaultKind,
  faulted,
} from "./_acp-ownership-evidence.ts";
import { applyEach } from "./_acp-ownership-model.ts";
import { FIRST_STEP, LAST_STEP, LATER_STEP, type ModelOp } from "./_acp-ownership-model-ops.ts";
import { deskOf, type Row, type Run, type Shell, taskOf } from "./_acp-ownership-run.ts";
import { backgrounded, ended, LOSE, opened, restarted, witnessed } from "./_acp-ownership-sequences.ts";
import type { Stage } from "./_acp-ownership-stage.ts";
import { answerOf } from "./_acp-ownership-stops.ts";
import { settled } from "./_acp-ownership-waits.ts";

/*
 * The scene of the evidence-fault sweep (`acp-ownership-faults.service.integration.test.ts`), made of the generated
 * model's own operations: three commands of one connection whose `agy` is then lost. One row is bound to its launch,
 * one waits for a launch that was never announced, and a third, bound to a launch of its own, stands by. In the
 * marked scene a translator has died in the middle of the bound row's Stop, just before its signal, so the folder
 * also holds that stop's mark.
 *
 * The sweep's entries are every file the folder then lists, each damaged in each way, with each of the two rows
 * asked. A file is named by where it lies, with the ids that differ from one making of the scene to the next (the
 * folder, the rows, the launches) replaced by what they are of.
 */

/** Which row a Stop is pressed on. */
type Asked = "bound" | "waiting";
/** What is done to a record before the Stop: nothing, or one of the faults a damaged record can have. */
type Damage = "intact" | Extract<FaultKind, "refused" | "truncated">;

interface Entry {
  /** The file, named so that it means the same file in every making of the scene. */
  readonly file: string;
  readonly kind: EvidenceKind;
  readonly damage: Damage;
  readonly asked: Asked;
  readonly isMarked: boolean;
}

/** What a Stop of an entry came to. */
interface Swept {
  readonly entry: Entry;
  /**
   * Refused with no signal sent; the row's own command ended and no other; or anything else, which is wrong: a signal
   * to another command, a signal with a refusal, or an outcome claimed of a command that still runs.
   */
  readonly verdict: "refused" | "right" | "wrong";
  readonly said: string;
}

interface Scene {
  readonly run: Run;
  readonly isMarked: boolean;
  readonly dir: string;
  readonly rows: Readonly<Record<Asked, Row>>;
  /** The bound row's own command. */
  readonly own: Shell;
}

const BEFORE_LOSS: readonly ModelOp[] = [
  witnessed("b", FIRST_STEP),
  backgrounded("b", FIRST_STEP),
  opened("other"),
  backgrounded("other", LATER_STEP),
  opened("b"),
  witnessed("b", LAST_STEP),
  backgrounded("b", LAST_STEP),
  LOSE,
];

async function sceneOn(
  stage: Stage,
  how: { readonly host: Killer; readonly isMarked: boolean },
): Promise<Scene> {
  const run = await startRun(stage, how.host);
  await applyEach(run, BEFORE_LOSS);
  const bound = run.rows.find((row) => row.toolUseId === taskOf(FIRST_STEP));
  const waiting = run.rows.find((row) => row.toolUseId === taskOf(LATER_STEP));
  const [own] = run.shells;
  const dir = run.connections[0]?.witness.dir;
  if (bound === undefined || waiting === undefined || own === undefined || dir === undefined) {
    throw new Error(`the sweep's scene could not be made: ${run.notes.join("; ")}`);
  }
  if (how.isMarked) {
    await applyEach(run, [{ kind: "crash", row: bound.n, at: "beforeSignal" }, ended("b"), LOSE]);
  }
  return { run, isMarked: how.isMarked, dir, rows: { bound, waiting }, own };
}

/** The file's name with the ids of this making of the scene replaced by what they are of. */
function nameIn(scene: Scene, file: EvidenceFile): string {
  let name = file.within;
  const said: readonly (readonly [string | undefined, string])[] = [
    [scene.rows.bound.id, "<the bound row>"],
    [scene.rows.waiting.id, "<the waiting row>"],
    ...scene.run.rows.map((row): readonly [string, string] => [row.id, `<row ${row.n}>`]),
    ...scene.run.shells.map((shell): readonly [string | undefined, string] => [
      shell.token,
      `<the launch of command ${shell.n}>`,
    ]),
  ];
  for (const [id, what] of said) {
    if (id !== undefined) {
      name = name.replace(id, what);
    }
  }
  return name;
}

/** Every entry of the scene: each file its folder lists, each damage, each row asked; and each row with none. */
async function entriesOf(scene: Scene, isMarked: boolean): Promise<readonly Entry[]> {
  const entries: Entry[] = [];
  const rows: readonly Asked[] = ["bound", "waiting"];
  for (const asked of rows) {
    entries.push({ file: "", kind: "other", damage: "intact", asked, isMarked });
    for (const file of await evidenceIn(scene.dir)) {
      // In the marked scene only the mark is new: every other file is swept in the plain one.
      if (!isMarked || file.kind === "mark") {
        const named = { file: nameIn(scene, file), kind: file.kind, asked, isMarked };
        entries.push({ ...named, damage: "refused" }, { ...named, damage: "truncated" });
      }
    }
  }
  return entries;
}

function verdictOf(scene: Scene, entry: Entry, answer: string): Swept["verdict"] {
  const over = scene.run.shells.filter((shell) => !isRunning(shell.child));
  if (answer === "refused" || answer === "absent") {
    if (over.length === 0) {
      return "refused";
    }
    return "wrong";
  }
  const isOwnAlone = over.length === 1 && over[0] === scene.own;
  // A stop that was begun and never confirmed is not begun again, whatever its mark says now.
  if (answer === "success" && entry.asked === "bound" && isOwnAlone && !entry.isMarked) {
    return "right";
  }
  return "wrong";
}

/**
 * One entry on a scene of its own: a translator resumes the session, the record is damaged, and Desktop presses Stop
 * on the row.
 */
async function sweptOn(scene: Scene, entry: Entry): Promise<Swept> {
  const { run } = scene;
  await applyEach(run, [ended("b"), restarted("resume")]);
  const file = (await evidenceIn(scene.dir)).find((listed) => nameIn(scene, listed) === entry.file);
  let fault: Awaited<ReturnType<typeof faulted>>;
  if (entry.damage !== "intact") {
    if (file === undefined) {
      throw new Error(`this making of the scene has no ${entry.file}`);
    }
    fault = await faulted(file.path, entry.damage);
  }
  const reply = answerOf(await deskOf(run).desk.stop(scene.rows[entry.asked].id, `sweep-${run.step}`));
  // The work of a signal the Stop sent is waited for by the system's own word, never by a count of milliseconds.
  await settled(run);
  const over = run.shells.filter((shell) => !isRunning(shell.child)).map((shell) => `command ${shell.n}`);
  let said = `${reply.answer} (${reply.words}); ended: ${over.join(", ") || "nothing"}`;
  if (entry.damage !== "intact" && fault === undefined) {
    said = `${said}; the record cannot have this damage`;
  }
  return { entry, verdict: verdictOf(scene, entry, reply.answer), said };
}

export type { Entry, Swept };
export { entriesOf, sceneOn, sweptOn };
