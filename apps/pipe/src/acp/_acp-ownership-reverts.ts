import { loseAgent, restartTranslator } from "./_acp-ownership-agent-ops.ts";
import { isFolder } from "./_acp-ownership-evidence.ts";
import type { Kept, ModelOp } from "./_acp-ownership-model-ops.ts";
import { openConnection, type Run, rowRecordOf, skipped } from "./_acp-ownership-run.ts";
import { isExpectedFsError } from "./acp-error.policy.ts";

/*
 * Records that say again what they said before a Stop wrote them, in a run of the ownership model
 * (`_acp-ownership-model.ts`). A Stop writes a record at a time (its rows, its launch's marks, a dispute, and what is
 * kept of them outside the folder), so the folder a later translator finds may hold some of those writes and not
 * others. The run keeps what every record of every folder, and of the stop ledger their roots hold, said when a Stop
 * was pressed. The revert ends the translator, puts one row's record back as it was then, and resumes the session over
 * what is left. `unwritten` does the same for any set of the records the Stop changed: the set it keeps is a prefix of
 * some order of those writes, and every prefix of every order is such a set, so the generator draws every durable
 * state between two writes of any Stop. A record a Stop writes twice, a stop's mark written as an intent and then
 * completed, may be kept as it was between the two (`midway`). What is kept outside the folder, which no folder put
 * back whole reaches, is put back only where it was not yet written in the order a Stop writes: a launch's entry
 * that a stop began on, after the folder's intent and before the signal, so only beside that intent left midway; a
 * dispute's, before the folder's own, so only with the folder's put back too. The state between the intent and the
 * entry is then drawn after the signal was sent, and is the same durable state the signal had not yet left: a command
 * that runs on through its signal is as running either way.
 *
 * Each is replayed after the fact, and not made by a death timed to fall there: a state that holds only while the
 * writer is in the middle of one call (a record renamed away before its replacement is linked) is not one of them.
 * What each `unwritten` left is noted in the run, record by record, so a test reads the durable states it reached and
 * not only what was drawn.
 */

/** Hooks a connection's folder holds for `agy`, which no Stop writes. */
const HOOKS = ".agents/";
/** The mode every record is written with: its owner's alone. */
const PRIVATE = "600";
/** Where a root keeps what its folders' stops did (`launch-stop-ledger-files.adapter.ts`). */
const LEDGER = "seatd-pipe-stops";
/** A stop's mark completed, and what it said before that: its intent (`acp-command-stop-markers.adapter.ts`). */
const SENT = "sent\n";
const INTENT = "intent\n";
const ID = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gu;

/** Every record under `dir` but its hooks, by its path, as it reads now. */
async function textsUnder(dir: string, said: Map<string, string>): Promise<void> {
  if (!(await isFolder(dir))) {
    return;
  }
  for (const file of new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: true, dot: true })) {
    let text: string | undefined;
    if (!file.startsWith(HOOKS)) {
      text = await readableText(`${dir}/${file}`);
    }
    if (text !== undefined) {
      said.set(`${dir}/${file}`, text);
    }
  }
}

/**
 * What every record of every folder of the run, and of its roots' stop ledgers, says now, by its path; a record that
 * cannot be read is left out.
 */
async function rowTexts(run: Run): Promise<ReadonlyMap<string, string>> {
  const said = new Map<string, string>();
  const roots = new Set<string>();
  for (const connection of run.connections) {
    const { dir } = connection.witness;
    roots.add(dir.slice(0, dir.lastIndexOf("/")));
    await textsUnder(dir, said);
  }
  for (const root of roots) {
    await textsUnder(`${root}/${LEDGER}`, said);
  }
  return said;
}

/** What a record says, or nothing when it cannot be read as it is now. */
async function readableText(path: string): Promise<string | undefined> {
  try {
    return await Bun.file(path).text();
  } catch (error: unknown) {
    // A record a fault made unreadable, or one gone since it was listed: what it says is not taken.
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The translator ends, the row's record says again what it said before the last Stop, and the session is resumed.
 * Nothing is done where that Stop did not write the record.
 */
async function revertRecord(run: Run, op: Extract<ModelOp, { kind: "revert" }>): Promise<void> {
  const row = run.rows[op.row];
  let path: string | undefined;
  if (row !== undefined) {
    path = rowRecordOf(row);
  }
  const was = run.presses.at(-1)?.before.get(path ?? "");
  if (path === undefined || was === undefined || (await textOf(path)) === was) {
    skipped(run, "the last Stop did not write that row's record");
    return;
  }
  if (openConnection(run) !== undefined) {
    await loseAgent(run);
  }
  run.stage.letGo();
  await Bun.write(path, was);
  await restartTranslator(run, "resume");
}

/** The records the last Stop changed, by path, in order: each with what it said before, or nothing for one it made. */
async function writtenByLastStop(run: Run): Promise<readonly (readonly [string, string | undefined])[]> {
  const before = run.presses.at(-1)?.before;
  if (before === undefined) {
    return [];
  }
  const now = await rowTexts(run);
  const paths = [...new Set([...before.keys(), ...now.keys()])].toSorted();
  return paths
    .filter((path) => before.get(path) !== now.get(path))
    .map((path) => [path, before.get(path)] as const);
}

/** A record by where it is in its folder or ledger, with the ids in its name left out, as a run's note says it. */
function placeOf(path: string): string {
  const ledger = path.lastIndexOf(`/${LEDGER}/`);
  if (ledger >= 0) {
    return `${LEDGER}/${path.slice(ledger + LEDGER.length + 2)}`.replaceAll(ID, "<id>");
  }
  const parts = path.split("/");
  const folder = parts.findIndex((part) => part.startsWith("seatd-pipe-launches-"));
  return parts
    .slice(folder + 1)
    .join("/")
    .replaceAll(ID, "<id>");
}

/**
 * What is drawn of a record the Stop wrote, kept outside the folder: put back only where the Stop writes it after
 * what the folder is drawn as saying (`launch-stop-ledger-files.adapter.ts`); otherwise kept.
 */
function choiceOf(path: string, drawn: ReadonlyMap<string, Kept>): Kept {
  const choice = drawn.get(path) ?? "kept";
  const at = path.lastIndexOf(`/${LEDGER}/`);
  if (at < 0 || choice !== "undone") {
    return choice;
  }
  const [entry, ...token] = path.slice(at + LEDGER.length + 2).split("-");
  const folderPlace = `/${entry}/${token.join("-")}`;
  const counterpart = [...drawn].find(([other]) => other.endsWith(folderPlace))?.[1];
  if (entry === "signalled" && counterpart === "midway") {
    return "undone";
  }
  if (entry === "disputed" && counterpart === "undone") {
    return "undone";
  }
  return "kept";
}

/** What a record the Stop wrote is left saying: what it said before, nothing, or its mark's intent. */
async function leave(path: string, was: string | undefined, kept: Kept): Promise<Kept> {
  if (kept === "midway" && (await textOf(path)) === SENT) {
    await Bun.write(path, INTENT);
    Bun.spawnSync(["chmod", PRIVATE, path]);
    return "midway";
  }
  if (kept !== "undone") {
    return "kept";
  }
  if (was === undefined) {
    await Bun.file(path).delete();
  } else {
    await Bun.write(path, was);
    Bun.spawnSync(["chmod", PRIVATE, path]);
  }
  return "undone";
}

/**
 * The translator ends with only the records `kept` picks of those the last Stop wrote, in the order of their paths,
 * and the session is resumed: one put back says what it said before that Stop, or is not there when the Stop made it,
 * and a stop's mark kept midway says its intent. Nothing is done when the Stop wrote nothing, or when every record it
 * wrote is kept as it is. What each record was left as is noted in the run.
 */
async function unwrite(run: Run, kept: readonly Kept[]): Promise<void> {
  const written = await writtenByLastStop(run);
  const drawn = new Map(
    written.map(([path], index) => [path, kept[index % Math.max(kept.length, 1)] ?? "kept"] as const),
  );
  const choices = written.map(([path]) => choiceOf(path, drawn));
  const isChanged = written.some(
    ([path], index) =>
      choices[index] === "undone" || (choices[index] === "midway" && path.includes("/signalled/")),
  );
  if (!isChanged) {
    skipped(run, "the last Stop wrote no record, or every record it wrote is kept as it is");
    return;
  }
  if (openConnection(run) !== undefined) {
    await loseAgent(run);
  }
  run.stage.letGo();
  const left: string[] = [];
  for (const [index, [path, was]] of written.entries()) {
    left.push(`${placeOf(path)}=${await leave(path, was, choices[index] ?? "kept")}`);
  }
  run.notes.push(`unwritten: ${left.join(", ")}`);
  await restartTranslator(run, "resume");
}

/** What the record says now; what it said before when it is no longer there, so that nothing is put back. */
async function textOf(path: string): Promise<string | undefined> {
  const record = Bun.file(path);
  if (await record.exists()) {
    return await record.text();
  }
  return undefined;
}

export { revertRecord, rowTexts, unwrite };
