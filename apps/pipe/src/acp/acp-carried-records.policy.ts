import { numberField, parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "./acp-json.types.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import { type LauncherIdentity, launcherOfWord, launcherWordOf } from "./acp-launcher-identity.policy.ts";

/*
 * The records a launch witness's folder keeps so that it can outlive its connection (`acp-carried-launches.policy.ts`):
 * what the folder is of, and one record for each row Desktop still shows. Nothing here does I/O: these are the records
 * as text.
 *
 * The records hold ids alone: no command line, description, title or prompt is ever written to them.
 */

/**
 * The one format these records are written in. Any other is a record of another build, and is never taken over:
 * format 1 named a folder's holder by its pid, where this one's holder is whoever has the folder's lease.
 */
const CARRY_FORMAT = 2;
/** What may name a row's file: the row ids the session mints (`acp-task-<uuid>`). */
const ROW_ID = /^[\w-]{1,128}$/u;
const GENERATION = /^[a-f0-9]{32}\.[1-9]\d{0,8}$/u;
const TASK_TYPES: ReadonlySet<string> = new Set(["local_bash"]);
/** A launch's token, as the hook mints one (`launch-witness-files.adapter.ts`). */
const LAUNCH_TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
/** What a row's record says of its launch while its invocation was bound to none yet. */
const PENDING_LAUNCH = "pending";
/** What it says while none was bound and no name `agy` gave is that invocation's alone: nothing is looked up for it. */
const UNNAMED_LAUNCH = "unnamed";

/**
 * Whose a folder's commands are now: the session its holder runs, and the launcher that started that holder. Both
 * move on when the folder is taken over, under its lease; where its launches were recorded never does.
 */
interface FolderSession {
  /** The CLI session the translator ran (`--session-id` or `--resume`). */
  readonly id: string | undefined;
  /**
   * The launcher that started the translator, as the translator read it alive at its start
   * (`acp-launcher-identity.policy.ts`); none when no launcher said which process it is, or the host did not
   * answer for it.
   */
  readonly launcher: LauncherIdentity | undefined;
}

/**
 * Where the folder's launches were recorded: the pid space and the boot their pids and starts are of. It is written
 * once, with the folder, and never changes: a later holder is another process, perhaps of another boot, and the
 * launches are not its own. Both are kept as they were read: whether a boot's identity is one a platform writes is
 * asked where two are compared (`bootIdOf`), so a record is never rewritten into something it did not say.
 */
interface FolderOrigin {
  readonly pidDomain: string | undefined;
  readonly bootId: string | undefined;
}

/** A boot's identity as a platform writes one: a UUID, from Linux's `boot_id` or macOS's `kern.bootsessionuuid`. */
const BOOT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
/** Linux writes its own in lower case. */
const LINUX_BOOT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

/**
 * The boot a record or a host names; nothing for text that is no boot's identity: given empty, blank, cut short, or
 * in any other words. Such text is not a boot that differs from another. It says nothing of which boot it was, on a
 * record's side and on the host's own alike, so nothing is concluded from it.
 */
function bootIdOf(text: string | undefined): string | undefined {
  if (text === undefined || !BOOT_ID.test(text)) {
    return undefined;
  }
  return text;
}

/** Whether a boot's identity is as Linux writes one, the only platform a reboot is proven on (`originScopeOf`). */
function isLinuxBootId(bootId: string): boolean {
  return LINUX_BOOT_ID.test(bootId);
}

/**
 * What a folder says of itself. Who holds the folder is not written here: its holder is the process that has its
 * lease (`acp-carried-folders.adapter.ts`), which the host takes back when that process ends.
 */
interface FolderOwner {
  /** The connection the folder was made for. It never changes, whoever holds the folder later. */
  readonly generation: string;
  readonly origin: FolderOrigin;
  /** The session the folder's commands belong to now: the one its last holder ran. */
  readonly session: FolderSession;
}

/** One row Desktop is shown for a command of the folder's connection. */
interface CarriedRowRecord {
  readonly generation: string;
  readonly rowId: string;
  /** The id Desktop knows the row's tool use by: the call's, or the task `agy` made of it. */
  readonly toolUseId: string;
  /**
   * A name `agy` itself gave the row's invocation, which the folder's witness recorded its launch under: its task's
   * name, or its call's own id.
   */
  readonly launchName: string;
  /**
   * The launch the row's invocation was bound to on its own connection, by its token; `conflict` when what the
   * witness recorded could not be one launch of that invocation alone; nothing when none was known yet and the launch
   * recorded under `launchName` may be taken for it; `unnamed` when none was known and none may be: its only name is a
   * call id that named another invocation of its connection too, so a launch recorded under it is not known to be
   * this row's, whatever other rows the folder still records.
   */
  readonly launch: string | "conflict" | "unnamed" | undefined;
  readonly taskType: string;
  readonly isBackgrounded: boolean;
}

/** A connection's generation: its translator's epoch and which of that translator's connections it is. */
function generationOf(epoch: string, ordinal: number): string {
  return `${epoch}.${ordinal}`;
}

function launcherRecordOf(launcher: LauncherIdentity | undefined): JsonValue {
  if (launcher === undefined) {
    return null;
  }
  return wireObject([
    ["pid", launcher.pid],
    ["start", launcher.start],
  ]);
}

/** The launcher a record names; none for a record that names no pid and start as a launcher says them. */
function launcherIn(record: JsonRecord | undefined): LauncherIdentity | undefined {
  const pid = numberField(record, "pid");
  const start = stringField(record, "start");
  if (pid === undefined || start === undefined) {
    return undefined;
  }
  return launcherOfWord(launcherWordOf({ pid, start }));
}

function ownerTextOf(owner: FolderOwner): string {
  const { session } = owner;
  return `${JSON.stringify(
    wireObject([
      ["format", CARRY_FORMAT],
      ["generation", owner.generation],
      [
        "origin",
        wireObject([
          ["pidDomain", owner.origin.pidDomain ?? null],
          ["bootId", owner.origin.bootId ?? null],
        ]),
      ],
      [
        "session",
        wireObject([
          ["id", session.id ?? null],
          ["launcher", launcherRecordOf(session.launcher)],
        ]),
      ],
    ]),
  )}\n`;
}

/** The owner a folder's `owner.json` names; nothing for another format, or for text that is not one in full. */
function ownerOf(text: string | undefined): FolderOwner | undefined {
  const record = parseJsonRecordLine(text?.trim() ?? "");
  if (record === undefined || record.format !== CARRY_FORMAT) {
    return undefined;
  }
  const generation = stringField(record, "generation");
  const origin = recordField(record, "origin");
  const session = recordField(record, "session");
  if (
    generation === undefined ||
    !GENERATION.test(generation) ||
    origin === undefined ||
    session === undefined
  ) {
    return undefined;
  }
  return {
    generation,
    origin: { pidDomain: stringField(origin, "pidDomain"), bootId: stringField(origin, "bootId") },
    session: { id: stringField(session, "id"), launcher: launcherIn(recordField(session, "launcher")) },
  };
}

function rowTextOf(row: CarriedRowRecord): string {
  return `${JSON.stringify(
    wireObject([
      ["format", CARRY_FORMAT],
      ["generation", row.generation],
      ["rowId", row.rowId],
      ["toolUseId", row.toolUseId],
      ["launchName", row.launchName],
      ["launch", row.launch ?? PENDING_LAUNCH],
      ["taskType", row.taskType],
      ["isBackgrounded", row.isBackgrounded],
    ]),
  )}\n`;
}

/** Whether `rowId` is a row id as the session mints one, which may name a row's file. */
function isRowId(rowId: string): boolean {
  return ROW_ID.test(rowId);
}

/**
 * Whether a row may be recorded at all: its id names its file, and what it is known by are ids a launch can be
 * announced under (`launchNameOfTask`) and nothing else, so no text of a command or a prompt reaches the record.
 */
function isRecordableRow(
  row: Pick<CarriedRowRecord, "rowId" | "toolUseId" | "launchName" | "launch">,
): boolean {
  return (
    ROW_ID.test(row.rowId) &&
    launchNameOfTask(row.toolUseId) !== undefined &&
    launchNameOfTask(row.launchName) !== undefined &&
    (row.launch === undefined ||
      row.launch === "conflict" ||
      row.launch === UNNAMED_LAUNCH ||
      LAUNCH_TOKEN.test(row.launch))
  );
}

/** A row's launch as its record says it; `unread` for anything a record of this format does not say. */
function launchOfRecord(said: string | undefined): CarriedRowRecord["launch"] | "unread" {
  if (said === PENDING_LAUNCH) {
    return undefined;
  }
  if (said === UNNAMED_LAUNCH) {
    return UNNAMED_LAUNCH;
  }
  if (said === "conflict" || (said !== undefined && LAUNCH_TOKEN.test(said))) {
    return said;
  }
  return "unread";
}

/** The row a record in `rows/` names; nothing for another format, or for text that is not one in full. */
function rowOf(text: string | undefined): CarriedRowRecord | undefined {
  const record = parseJsonRecordLine(text?.trim() ?? "");
  if (record === undefined || record.format !== CARRY_FORMAT) {
    return undefined;
  }
  const generation = stringField(record, "generation");
  const rowId = stringField(record, "rowId");
  const toolUseId = stringField(record, "toolUseId");
  const launchName = stringField(record, "launchName");
  const launch = launchOfRecord(stringField(record, "launch"));
  const taskType = stringField(record, "taskType");
  const { isBackgrounded } = record;
  if (
    generation === undefined ||
    !GENERATION.test(generation) ||
    rowId === undefined ||
    toolUseId === undefined ||
    launchName === undefined ||
    launch === "unread" ||
    !isRecordableRow({ rowId, toolUseId, launchName, launch }) ||
    taskType === undefined ||
    !TASK_TYPES.has(taskType) ||
    typeof isBackgrounded !== "boolean"
  ) {
    return undefined;
  }
  return { generation, rowId, toolUseId, launchName, launch, taskType, isBackgrounded };
}

export type { CarriedRowRecord, FolderOrigin, FolderOwner, FolderSession };
export {
  bootIdOf,
  generationOf,
  isLinuxBootId,
  isRecordableRow,
  isRowId,
  ownerOf,
  ownerTextOf,
  rowOf,
  rowTextOf,
};
