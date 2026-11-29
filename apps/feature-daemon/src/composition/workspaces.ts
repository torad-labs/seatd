import type { WorkspaceRepository } from "#features/workspaces/workspace.repository.ts";
import { createWorkspacesService, type WorkspacesService } from "#features/workspaces/workspaces.service.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { ServerDeclarations, ServerSeats } from "#server/feature-ports.port.ts";

/** The workspace feature sees known seat names through a port, never another feature's registry. */
export function workspaceServiceOf(parts: {
  readonly repository: WorkspaceRepository;
  readonly ids: IdSource;
  readonly seats: Pick<ServerSeats, "list">;
  readonly declarations: Pick<ServerDeclarations, "get">;
}): WorkspacesService {
  return createWorkspacesService({
    repository: parts.repository,
    ids: parts.ids,
    isKnownSeat: (seat: string): boolean => {
      if (parts.seats.list().some((row) => row.seat === seat)) {
        return true;
      }
      const declared = parts.declarations.get(seat);
      return declared.ok || declared.error.kind !== "unknownSeat";
    },
  });
}
