import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  stringField,
} from "../acp/acp-json.policy.ts";
import type { JsonValue } from "../acp/acp-json.types.ts";
import {
  folderNamesSync,
  removeFolderSync,
  writeOwnTextSync,
} from "../adapters/host-files/check-files.adapter.ts";
import {
  privateFolderRefusalSync,
  readPrivateRecordSync,
} from "../adapters/host-files/private-record.adapter.ts";
import { isRunning } from "./check-lock.adapter.ts";
import { markedPids } from "./check-processes.adapter.ts";
import { type ProcessRow, stillRunning } from "./check-processes.policy.ts";
import { processTable } from "./check-table.adapter.ts";

/*
 * The folders of runs that are gone. A run that is not kept leaves its folder in place only when something of it may
 * still use it (a process outlived its end, or one a second stop signal killed did not go), and then notes who it was:
 * its pid, its environment mark and every process of it that it knew. The next check's start removes such a folder
 * once it can prove the run is gone: the folder is a private directory of this user named as a check's, the note is
 * a private file of this user's, the run's own process is not running, no process it knew is running (by pid and
 * command line, so a pid given to another program is not taken for it), and, where the system shows environments,
 * no process carries its mark. Anything short of that proof is left as it is. A run that never wrote a note (one
 * killed outright) is never removed this way; its folder is named nowhere and stays for the person to remove.
 */

const RUN_FOLDER_PREFIX = "seatd-check-";
const LEFT_NOTE = "seatd-check-left.json";
/** Far larger than any note: a pid, a mark and the command lines of the run's processes. */
const MAX_NOTE_BYTES = 1_048_576;

/** Who a run whose folder was left was, so a later start can tell when it is gone. */
interface LeftNote {
  readonly pid: number;
  readonly mark: string;
  readonly rows: readonly ProcessRow[];
}

/** Notes in `folder`, which is being left in place, who its run was; says on stderr when it cannot. */
function noteLeft(folder: string, note: LeftNote): void {
  try {
    writeOwnTextSync(`${folder}/${LEFT_NOTE}`, JSON.stringify(note));
  } catch (error: unknown) {
    process.stderr.write(
      `seatd-pipe --check: ${folder} will not be removed by a later check: ${String(error)}\n`,
    );
  }
}

function rowOf(raw: JsonValue): ProcessRow | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  const pid = numberField(raw, "pid");
  const ppid = numberField(raw, "ppid");
  const args = stringField(raw, "args");
  if (pid === undefined || ppid === undefined || args === undefined) {
    return undefined;
  }
  return { pid, ppid, args };
}

/** The note in `folder`, when it is a private folder of this user's holding a private note that reads whole. */
function noteIn(folder: string): LeftNote | undefined {
  if (privateFolderRefusalSync(folder) !== undefined) {
    return undefined;
  }
  const read = readPrivateRecordSync(`${folder}/${LEFT_NOTE}`, MAX_NOTE_BYTES);
  if (read.kind !== "record") {
    return undefined;
  }
  const raw = parseJsonRecordLine(read.text);
  const pid = numberField(raw, "pid");
  const mark = stringField(raw, "mark");
  const rows = arrayField(raw, "rows").map(rowOf);
  const known = rows.filter((row): row is ProcessRow => row !== undefined);
  if (pid === undefined || mark === undefined || known.length !== rows.length) {
    return undefined;
  }
  return { pid, mark, rows: known };
}

/** Removes `folder`; says on stderr when it cannot, and answers whether it did. */
function removedSync(folder: string): boolean {
  try {
    removeFolderSync(folder);
    return true;
  } catch (error: unknown) {
    process.stderr.write(
      `seatd-pipe --check: could not remove ${folder}, left by a run that is gone: ${String(error)}\n`,
    );
    return false;
  }
}

/** Removes, under `parent`, the folder of every run proven gone; answers the folders removed. */
async function sweepGoneRuns(parent: string): Promise<readonly string[]> {
  const left = (folderNamesSync(parent) ?? [])
    .filter((name) => name.startsWith(RUN_FOLDER_PREFIX))
    .map((name) => ({ folder: `${parent}/${name}`, note: noteIn(`${parent}/${name}`) }))
    .filter((each): each is { folder: string; note: LeftNote } => each.note !== undefined);
  if (left.length === 0) {
    return [];
  }
  const rows = await processTable();
  const removed: string[] = [];
  for (const { folder, note } of left) {
    const isGone =
      !isRunning(note.pid) && stillRunning(rows, note.rows).length === 0 && markedPids(note.mark).size === 0;
    if (isGone && removedSync(folder)) {
      removed.push(folder);
    }
  }
  return removed;
}

export type { LeftNote };
export { noteLeft, sweepGoneRuns };
