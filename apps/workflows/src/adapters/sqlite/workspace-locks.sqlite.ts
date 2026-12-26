import { isPathWithin } from "@seatd/host/confinement.port";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface LockRow {
  readonly environmentId: string;
  readonly workspacePath: string;
  readonly run: string;
  readonly capId: string;
  readonly state: string;
}

function isConflictingPath(workspacePath: string, existing: LockRow): boolean {
  if (existing.workspacePath.length === 0) {
    return false;
  }
  return (
    isPathWithin(workspacePath, existing.workspacePath) || isPathWithin(existing.workspacePath, workspacePath)
  );
}

function checkLockRow(
  existing: LockRow,
  input: {
    readonly environmentId: string;
    readonly workspacePath: string;
    readonly run: string;
    readonly capId: string;
  },
): "same" | "none" {
  const isSameEnv = existing.environmentId === input.environmentId;
  if (!(isSameEnv || isConflictingPath(input.workspacePath, existing))) {
    return "none";
  }
  const target = existing.workspacePath || input.environmentId;
  if (existing.state === "quarantined") {
    throw new Error(
      `Exclusive workspace ${target} is quarantined; reset it with action "resetWorkspace" (or WorkflowProgramClient.resetWorkspace) after verifying cleanup`,
    );
  }
  if (existing.run !== input.run || existing.capId !== input.capId) {
    throw new Error(`Exclusive workspace ${target} is already locked by run ${existing.run}`);
  }
  if (isSameEnv) {
    return "same";
  }
  return "none";
}

function ensureWorkspaceLocksSchema(db: WorkflowStore["db"]): void {
  const cols = db
    .query<{ name: string }, []>("PRAGMA table_info(workspace_locks)")
    .all()
    .map((col) => col.name);
  if (!cols.includes("workspace_path")) {
    db.run("ALTER TABLE workspace_locks ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''");
  }
}

function acquireWorkspaceLockRow(
  db: WorkflowStore["db"],
  input: {
    readonly environmentId: string;
    readonly workspacePath: string;
    readonly run: string;
    readonly capId: string;
  },
): void {
  db.transaction(() => {
    const rows = db
      .query<LockRow, []>(
        "SELECT environment_id AS environmentId, workspace_path AS workspacePath, run, cap_id AS capId, state FROM workspace_locks",
      )
      .all();
    for (const existing of rows) {
      if (checkLockRow(existing, input) === "same") {
        return;
      }
    }
    db.run(
      "INSERT INTO workspace_locks(environment_id, workspace_path, run, cap_id, state) VALUES(?,?,?,?,?)",
      [input.environmentId, input.workspacePath, input.run, input.capId, "locked"],
    );
  }).immediate();
}

function releaseWorkspaceLockRow(
  db: WorkflowStore["db"],
  environmentId: string,
  run: string,
  isClean: boolean,
): void {
  db.transaction(() => {
    if (isClean) {
      db.run("DELETE FROM workspace_locks WHERE environment_id=? AND run=?", [environmentId, run]);
    } else {
      db.run("UPDATE workspace_locks SET state='quarantined' WHERE environment_id=? AND run=?", [
        environmentId,
        run,
      ]);
    }
  }).immediate();
}

function resetWorkspaceLockRow(db: WorkflowStore["db"], environmentId: string): boolean {
  let cleared = false;
  db.transaction(() => {
    const existing = db
      .query<{ state: string }, [string]>("SELECT state FROM workspace_locks WHERE environment_id=?")
      .get(environmentId);
    if (existing !== null) {
      if (existing.state === "locked") {
        throw new Error(`Exclusive workspace ${environmentId} is currently locked by an active run`);
      }
      db.run("DELETE FROM workspace_locks WHERE environment_id=?", [environmentId]);
      cleared = true;
    }
  }).immediate();
  return cleared;
}

export {
  acquireWorkspaceLockRow,
  ensureWorkspaceLocksSchema,
  releaseWorkspaceLockRow,
  resetWorkspaceLockRow,
};
