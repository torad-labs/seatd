import type { JsonRecord } from "./acp.types.ts";
import { numberField, parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The records a launch witness's folder keeps so that it can outlive its connection (`acp-carried-launches.policy.ts`):
 * who holds the folder, and one record for each row Desktop still shows. Nothing here does I/O: these are the records
 * as text.
 *
 * The records hold ids alone: no command line, description, title or prompt is ever written to them.
 */

/** The one format these records are written in. Any other is a record of another build, and is never taken over. */
const CARRY_FORMAT = 1;
/** What may name a row's file: the row ids the session mints (`acp-task-<uuid>`). */
const ROW_ID = /^[\w-]{1,128}$/u;
const EPOCH = /^[a-f0-9]{32}$/u;
const GENERATION = /^[a-f0-9]{32}\.[1-9]\d{0,8}$/u;
const TASK_TYPES: ReadonlySet<string> = new Set(["local_bash"]);

/** The translator that holds a runtime folder: one life of one pid, on one boot of one pid space. */
interface FolderHolder {
  /** That translator's own random name, the first half of every generation it makes. */
  readonly epoch: string;
  readonly pid: number;
  /** The start of that pid's life, as the host's own process reads write it. */
  readonly start: string;
  readonly pidDomain: string | undefined;
  readonly bootId: string | undefined;
}

/** The session a folder's commands belong to, by the two ids a later translator may be given again. */
interface FolderSession {
  /** The CLI session the translator ran (`--session-id` or `--resume`). */
  readonly id: string | undefined;
  /** Desktop's own id for the session, where it gives one (`CLAUDE_CODE_HOST_SESSION_ID`). */
  readonly hostSessionId: string | undefined;
}

/**
 * Where the folder's launches were recorded: the pid space and the boot their pids and starts are of. It is written
 * once, with the folder, and never changes: a later holder is another process, perhaps of another boot, and the
 * launches are not its own.
 */
interface FolderOrigin {
  readonly pidDomain: string | undefined;
  readonly bootId: string | undefined;
}

interface FolderOwner {
  /** The connection the folder was made for. It never changes, whoever holds the folder later. */
  readonly generation: string;
  readonly origin: FolderOrigin;
  readonly holder: FolderHolder;
  readonly session: FolderSession;
  /** The holder closed in order and will not touch the folder again. */
  readonly isReleased: boolean;
}

/** One row Desktop is shown for a command of the folder's connection. */
interface CarriedRowRecord {
  readonly generation: string;
  readonly rowId: string;
  /** The id Desktop knows the row's tool use by: the call's, or the task `agy` made of it. */
  readonly toolUseId: string;
  /** The name the folder's witness recorded the launch under. */
  readonly launchName: string;
  readonly taskType: string;
  readonly isBackgrounded: boolean;
}

/** A connection's generation: its translator's epoch and which of that translator's connections it is. */
function generationOf(epoch: string, ordinal: number): string {
  return `${epoch}.${ordinal}`;
}

function ownerTextOf(owner: FolderOwner): string {
  const { holder, session } = owner;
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
        "holder",
        wireObject([
          ["epoch", holder.epoch],
          ["pid", holder.pid],
          ["start", holder.start],
          ["pidDomain", holder.pidDomain ?? null],
          ["bootId", holder.bootId ?? null],
        ]),
      ],
      [
        "session",
        wireObject([
          ["id", session.id ?? null],
          ["hostSessionId", session.hostSessionId ?? null],
        ]),
      ],
      ["released", owner.isReleased],
    ]),
  )}\n`;
}

function holderOf(record: JsonRecord | undefined): FolderHolder | undefined {
  const epoch = stringField(record, "epoch");
  const pid = numberField(record, "pid");
  const start = stringField(record, "start");
  if (
    epoch === undefined ||
    !EPOCH.test(epoch) ||
    pid === undefined ||
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    start === undefined ||
    start.length === 0
  ) {
    return undefined;
  }
  return {
    epoch,
    pid,
    start,
    pidDomain: stringField(record, "pidDomain"),
    bootId: stringField(record, "bootId"),
  };
}

/** The owner a folder's `owner.json` names; nothing for another format, or for text that is not one in full. */
function ownerOf(text: string | undefined): FolderOwner | undefined {
  const record = parseJsonRecordLine(text?.trim() ?? "");
  if (record === undefined || record.format !== CARRY_FORMAT) {
    return undefined;
  }
  const generation = stringField(record, "generation");
  const origin = recordField(record, "origin");
  const holder = holderOf(recordField(record, "holder"));
  const session = recordField(record, "session");
  const { released } = record;
  if (
    generation === undefined ||
    !GENERATION.test(generation) ||
    origin === undefined ||
    holder === undefined ||
    session === undefined ||
    typeof released !== "boolean"
  ) {
    return undefined;
  }
  return {
    generation,
    origin: { pidDomain: stringField(origin, "pidDomain"), bootId: stringField(origin, "bootId") },
    holder,
    session: { id: stringField(session, "id"), hostSessionId: stringField(session, "hostSessionId") },
    isReleased: released,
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
      ["taskType", row.taskType],
      ["isBackgrounded", row.isBackgrounded],
    ]),
  )}\n`;
}

/** Whether a row may be recorded at all: its id names its file. */
function isRecordableRow(rowId: string): boolean {
  return ROW_ID.test(rowId);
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
  const taskType = stringField(record, "taskType");
  const { isBackgrounded } = record;
  if (
    generation === undefined ||
    !GENERATION.test(generation) ||
    rowId === undefined ||
    !ROW_ID.test(rowId) ||
    toolUseId === undefined ||
    launchName === undefined ||
    taskType === undefined ||
    !TASK_TYPES.has(taskType) ||
    typeof isBackgrounded !== "boolean"
  ) {
    return undefined;
  }
  return { generation, rowId, toolUseId, launchName, taskType, isBackgrounded };
}

export type { CarriedRowRecord, FolderHolder, FolderOrigin, FolderOwner, FolderSession };
export { generationOf, isRecordableRow, ownerOf, ownerTextOf, rowOf, rowTextOf };
