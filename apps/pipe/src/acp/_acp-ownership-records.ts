import { setAside } from "./_acp-ownership-absences.ts";
import {
  type Fault,
  type FaultKind,
  faulted,
  nameRecordOf,
  repaired,
  rowSaid,
} from "./_acp-ownership-evidence.ts";
import type { ModelOp, Target } from "./_acp-ownership-model-ops.ts";
import {
  CALL_IDS,
  deskOf,
  openConnection,
  type Run,
  rowRecordOf,
  type Shell,
  skipped,
  taskOf,
} from "./_acp-ownership-run.ts";

/*
 * What a writer of the runtime folder does in a run of the ownership model (`_acp-ownership-model.ts`): a record
 * damaged and repaired (`_acp-ownership-evidence.ts`), a row of another name that lays claim to a command's launch,
 * and a second row recorded under an id another folder already records. The claim and the second row are recorded
 * by the connection's own witness, as any row is.
 */

/** The faults each kind of record can have. */
const FAULTS_OF: Readonly<Record<Target["record"], ReadonlySet<FaultKind>>> = {
  owner: new Set([
    "refused",
    "session",
    "sessionEmpty",
    "sessionBlank",
    "sessionNull",
    "bootEmpty",
    "bootNil",
    "bootOnes",
  ]),
  name: new Set(["refused", "truncated", "ambiguous", "hidden"]),
  rowName: new Set(["refused", "truncated", "ambiguous"]),
  row: new Set(["refused"]),
  arrival: new Set(["refused"]),
  mark: new Set(["refused", "hidden", "lost"]),
};

/** The record a fault is to be made of, and the fault this kind of record can have. */
async function targetOf(
  run: Run,
  op: Extract<ModelOp, { kind: "damage" }>,
): Promise<{ readonly path: string; readonly how: FaultKind } | undefined> {
  const { target } = op;
  let path: string | undefined;
  if (target.record === "owner") {
    path = folderTargetOf(run, target.folder, (): string => "owner.json");
  } else if (target.record === "name") {
    path = folderTargetOf(run, target.folder, (dir: string): string =>
      nameRecordOf(dir, nameOf(target)).slice(dir.length + 1),
    );
  } else if (target.record === "row" || target.record === "rowName") {
    path = await rowTargetOf(run, target);
  } else {
    path = shellTargetOf(run, target);
  }
  if (path === undefined) {
    return undefined;
  }
  if (FAULTS_OF[target.record].has(op.how)) {
    return { path, how: op.how };
  }
  return { path, how: "refused" };
}

/** Makes the fault of the record: moved aside where the fault is that it is not there, changed where it lies otherwise. */
async function faultOf(run: Run, path: string, how: FaultKind): Promise<Fault | undefined> {
  if (how === "hidden" || how === "lost") {
    return await setAside(path, { aside: `${run.stage.root}/aside`, kind: how });
  }
  return await faulted(path, how);
}

/** A record of the `folder`th connection's folder, by its path within it; none when there is no such folder. */
function folderTargetOf(run: Run, folder: number, within: (dir: string) => string): string | undefined {
  const dir = run.connections[folder]?.witness.dir;
  if (dir === undefined) {
    return undefined;
  }
  return `${dir}/${within(dir)}`;
}

function nameOf(target: Extract<Target, { record: "name" }>): string {
  if (typeof target.of === "number") {
    return taskOf(target.of);
  }
  return CALL_IDS[target.of];
}

async function rowTargetOf(
  run: Run,
  target: Extract<Target, { record: "row" | "rowName" }>,
): Promise<string | undefined> {
  const row = run.rows[target.row];
  if (row?.connection === undefined) {
    return undefined;
  }
  const record = `${row.connection.witness.dir}/rows/${row.id}.json`;
  if (target.record === "row") {
    return record;
  }
  const { launchName } = await rowSaid(record);
  if (launchName === undefined) {
    return undefined;
  }
  return nameRecordOf(row.connection.witness.dir, launchName);
}

function shellTargetOf(
  run: Run,
  target: Extract<Target, { record: "arrival" | "mark" }>,
): string | undefined {
  const shell = run.shells[target.shell];
  if (shell?.token === undefined) {
    return undefined;
  }
  let folder = "launches";
  if (target.record === "mark") {
    folder = "signalled";
  }
  return `${shell.connection.witness.dir}/${folder}/${shell.token}`;
}

async function damageRecord(run: Run, op: Extract<ModelOp, { kind: "damage" }>): Promise<void> {
  const target = await targetOf(run, op);
  if (target === undefined || run.faults.some((made) => made.fault.path === target.path)) {
    skipped(run, "there is no such record, or it is damaged already");
    return;
  }
  const fault = await faultOf(run, target.path, target.how);
  if (fault === undefined) {
    skipped(run, "the record is not there, or cannot have this fault");
    return;
  }
  run.faults.push({ fault, desk: deskOf(run).n });
}

/**
 * A record damaged by where it lies, as a sweep of a folder's own listing does. A record of braces cut after its
 * last one still reads whole, so it is cut and not counted as unknown; a record of lines ends with its newline, and
 * cut before it cannot be read as it was written. False when the record cannot have the damage.
 */
async function damageFile(
  run: Run,
  damage: { readonly path: string; readonly how: Extract<FaultKind, "refused" | "truncated"> },
): Promise<boolean> {
  const fault = await faulted(damage.path, damage.how);
  if (fault === undefined) {
    return false;
  }
  if (damage.how === "refused" || !damage.path.endsWith(".json")) {
    run.faults.push({ fault, desk: deskOf(run).n });
  }
  return true;
}

async function repairRecord(run: Run, index: number): Promise<void> {
  const made = run.faults[index];
  if (made === undefined || made.fault.kind === "lost" || made.isSticky === true) {
    skipped(run, "there is no such fault, or what it took cannot be put back");
    return;
  }
  run.faults.splice(index, 1);
  await repaired(made.fault);
}

/** The names a launch of the command was announced under that no row of its invocation is recorded under. */
async function freeNamesOf(run: Run, shell: Shell): Promise<readonly string[]> {
  const taken = new Set<string>();
  for (const row of run.rows.filter((known) => known.use === shell.use)) {
    const { launchName } = await rowSaid(rowRecordOf(row) ?? "");
    if (launchName !== undefined) {
      taken.add(launchName);
    }
  }
  if (taken.size === 0) {
    return [];
  }
  return [taskOf(shell.step), shell.callId].filter((name) => !taken.has(name));
}

/**
 * A row of another name lays claim to the command's launch, recorded by the connection's own witness. It is made
 * only once the command's invocation was answered and has a recorded row, so that the claim's name is another
 * invocation's by the folder's own word and never a second face of this one.
 */
async function claimLaunch(run: Run, op: Extract<ModelOp, { kind: "claim" }>): Promise<void> {
  const shell = run.shells[op.shell];
  if (shell?.token === undefined || shell.use?.isAnswered !== true || !shell.connection.isOpen) {
    skipped(run, "there is no such command of an answered call on the open connection");
    return;
  }
  const [name] = await freeNamesOf(run, shell);
  if (name === undefined) {
    skipped(run, "the command's invocation has no recorded row, or no other name");
    return;
  }
  const id = `acp-task-claim-${run.rows.length}`;
  let launch: string | undefined;
  if (op.isBound) {
    launch = shell.token;
  }
  const row = { rowId: id, toolUseId: id, launchName: name, launch };
  shell.connection.witness.noteRow?.({
    ...row,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "another row",
  });
  const made = { toolUseId: id, face: "claim" as const, use: undefined, claimed: shell };
  run.rows.push({
    n: run.rows.length,
    id,
    ...made,
    connection: shell.connection,
    lineage: shell.connection.desk.lineage,
    isToldOver: false,
  });
}

/** The open connection's folder records a second row under the id of a row of another folder. */
function duplicateRow(run: Run, op: Extract<ModelOp, { kind: "duplicate" }>): void {
  const connection = openConnection(run);
  const row = run.rows[op.row];
  const shell = run.shells[op.shell];
  const isElsewhere = row?.use !== undefined && row.connection !== connection;
  if (
    connection === undefined ||
    !isElsewhere ||
    shell?.token === undefined ||
    shell.connection !== connection
  ) {
    skipped(run, "there is no row of another folder, or no command of the open connection");
    return;
  }
  connection.witness.noteRow?.({
    rowId: row.id,
    toolUseId: shell.callId,
    launchName: shell.callId,
    launch: shell.token,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "a second row of that id",
  });
  run.contested.add(row.id);
}

export { claimLaunch, damageFile, damageRecord, duplicateRow, faultOf, repairRecord };
