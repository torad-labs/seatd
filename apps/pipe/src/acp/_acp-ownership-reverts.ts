import { loseAgent, restartTranslator } from "./_acp-ownership-agent-ops.ts";
import { isFolder } from "./_acp-ownership-evidence.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import { openConnection, type Run, rowRecordOf, skipped } from "./_acp-ownership-run.ts";
import { isExpectedFsError } from "./acp-error.policy.ts";

/*
 * Records that say again what they said before a Stop wrote them, in a run of the ownership model
 * (`_acp-ownership-model.ts`). A Stop writes a record at a time (its rows, its launch's marks, a dispute), so the
 * folder a later translator finds may hold some of those writes and not others. The run keeps what every record of
 * every folder said when a Stop was pressed. The revert ends the translator, puts one row's record back as it was then,
 * and resumes the session over what is left. `unwritten` does the same for any set of the records the Stop changed:
 * the set it keeps is a prefix of some order of those writes, and every prefix of every order is such a set, so the
 * generator draws every durable state between two writes of any Stop.
 *
 * Each is replayed after the fact, and not made by a death timed to fall there: a state that holds only while the
 * writer is in the middle of one call (a record renamed away before its replacement is linked) is not one of them.
 * The stop ledger beside a folder (`<folder>.stops`) is not the folder's and is not put back: it is what tells a folder
 * put back whole from one never stopped.
 */

/** Hooks a connection's folder holds for `agy`, which no Stop writes. */
const HOOKS = ".agents/";
/** The mode every record is written with: its owner's alone. */
const PRIVATE = "600";

/** What every record of every folder of the run says now, by its path; a record that cannot be read is left out. */
async function rowTexts(run: Run): Promise<ReadonlyMap<string, string>> {
  const said = new Map<string, string>();
  for (const connection of run.connections) {
    const { dir } = connection.witness;
    if (await isFolder(dir)) {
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

/**
 * The translator ends with only the records `kept` picks of those the last Stop wrote, in the order of their paths,
 * and the session is resumed: every other one says what it said before that Stop, or is not there when the Stop made
 * it. Nothing is done when the Stop wrote nothing, or when every record it wrote is kept.
 */
async function unwrite(run: Run, kept: readonly boolean[]): Promise<void> {
  const written = await writtenByLastStop(run);
  const undone = written.filter((_, index) => kept[index % Math.max(kept.length, 1)] !== true);
  if (undone.length === 0) {
    skipped(run, "the last Stop wrote no record, or every record it wrote is kept");
    return;
  }
  if (openConnection(run) !== undefined) {
    await loseAgent(run);
  }
  run.stage.letGo();
  for (const [path, was] of undone) {
    if (was === undefined) {
      await Bun.file(path).delete();
    } else {
      await Bun.write(path, was);
      Bun.spawnSync(["chmod", PRIVATE, path]);
    }
  }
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
