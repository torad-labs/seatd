import { WORKSPACE_LIMITS, type Workspace } from "@seatd/protocol/workspace.types";
import type { WorkspaceRepository, WorkspaceStored } from "./workspace.repository.ts";

function createWorkspaceRepositoryMemory(): WorkspaceRepository {
  const rows = new Map<string, Workspace>();
  return {
    get: (id: string): Workspace | undefined => {
      const row = rows.get(id);
      if (row === undefined) {
        return undefined;
      }
      return structuredClone(row);
    },
    list: (): readonly Workspace[] => [...rows.values()].map((row) => structuredClone(row)),
    put: (request: {
      readonly workspace: Workspace;
      readonly expectedRevision: number | null;
    }): WorkspaceStored => {
      const { workspace, expectedRevision } = request;
      const current = rows.get(workspace.id);
      if ((current?.revision ?? null) !== expectedRevision) {
        return "conflict";
      }
      if ([...rows.values()].some((row) => row.name === workspace.name && row.id !== workspace.id)) {
        return "nameTaken";
      }
      if (current === undefined && rows.size >= WORKSPACE_LIMITS.workspaces) {
        return "limit";
      }
      rows.set(workspace.id, structuredClone(workspace));
      return "saved";
    },
    remove: (request: { readonly id: string; readonly expectedRevision: number }): boolean => {
      if (rows.get(request.id)?.revision !== request.expectedRevision) {
        return false;
      }
      return rows.delete(request.id);
    },
  };
}

export { createWorkspaceRepositoryMemory };
