import type { Database } from "bun:sqlite";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { WORKSPACE_LIMITS, type Workspace } from "@seatd/protocol/workspace.types";
import { readWorkspace } from "@seatd/protocol/workspace-reader";
import type { WorkspaceRepository, WorkspaceStored } from "#features/workspaces/workspace.repository.ts";

const WORKSPACES_MIGRATION_SQL = `
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  body TEXT NOT NULL
);
`;
interface WorkspaceRow {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly body: string;
}
function workspaceOf(row: WorkspaceRow): Workspace {
  const value: JsonValue = JSON.parse(row.body);
  const decoded = readWorkspace(value);
  if (
    !decoded.ok ||
    decoded.value.id !== row.id ||
    decoded.value.name !== row.name ||
    decoded.value.revision !== row.revision
  ) {
    throw new Error("stored workspace is invalid");
  }
  return decoded.value;
}
/** Every write is one SQLite transaction, including the revision, unique name and capacity checks. */
function createWorkspaceRepositorySqlite(database: Database): WorkspaceRepository {
  const select = database.query<WorkspaceRow, [string]>(
    "SELECT id, name, revision, body FROM workspaces WHERE id = ?",
  );
  const all = database.query<WorkspaceRow, []>(
    "SELECT id, name, revision, body FROM workspaces ORDER BY rowid",
  );
  const count = database.query<
    {
      readonly total: number;
    },
    []
  >("SELECT count(*) AS total FROM workspaces");
  const named = database.query<
    {
      readonly id: string;
    },
    [string]
  >("SELECT id FROM workspaces WHERE name = ?");
  const upsert = database.query<never, [string, string, number, string]>(
    "INSERT INTO workspaces (id, name, revision, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, revision = excluded.revision, body = excluded.body",
  );
  const remove = database.query<never, [string, number]>(
    "DELETE FROM workspaces WHERE id = ? AND revision = ?",
  );
  const put = database.transaction(
    (request: {
      readonly workspace: Workspace;
      readonly expectedRevision: number | null;
    }): WorkspaceStored => {
      const { workspace, expectedRevision } = request;
      const current = select.get(workspace.id);
      if ((current?.revision ?? null) !== expectedRevision) {
        return "conflict";
      }
      const sameName = named.get(workspace.name);
      if (sameName !== null && sameName.id !== workspace.id) {
        return "nameTaken";
      }
      if (current === null && (count.get()?.total ?? 0) >= WORKSPACE_LIMITS.workspaces) {
        return "limit";
      }
      upsert.run(workspace.id, workspace.name, workspace.revision, JSON.stringify(workspace));
      return "saved";
    },
  );
  return {
    get: (id: string): Workspace | undefined => {
      const row = select.get(id);
      if (row === null) {
        return undefined;
      }
      return workspaceOf(row);
    },
    list: (): readonly Workspace[] => all.all().map(workspaceOf),
    put: (request: {
      readonly workspace: Workspace;
      readonly expectedRevision: number | null;
    }): WorkspaceStored => put.immediate(request),
    remove: (request: { readonly id: string; readonly expectedRevision: number }): boolean =>
      remove.run(request.id, request.expectedRevision).changes === 1,
  };
}

export { createWorkspaceRepositorySqlite, WORKSPACES_MIGRATION_SQL };
