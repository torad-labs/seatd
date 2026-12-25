import type { WorkspaceRepository } from "#features/workspaces/workspace.repository.ts";
import { createWorkspacesService, type WorkspacesService } from "#features/workspaces/workspaces.service.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { ServerDeclarations, ServerSeats } from "#server/feature-ports.port.ts";

/** The workspace feature sees known seat names through a port, never another feature's registry. */
export function workspaceServiceOf(parts: {
  readonly repository: WorkspaceRepository;
  readonly ids: IdSource;
  readonly seats: Pick<ServerSeats, "seatOf" | "summary">;
  readonly declarations: Pick<ServerDeclarations, "get">;
}): WorkspacesService {
  return createWorkspacesService({
    repository: parts.repository,
    ids: parts.ids,
    knownNameOf: (raw: string): string | undefined => {
      const name = parseSeatName(raw);
      if (!name.ok) {
        return undefined;
      }
      const summary = parts.seats.summary(parts.seats.seatOf(name.value));
      if (summary !== undefined) {
        return summary.name;
      }
      const declared = parts.declarations.get(raw);
      if (declared.ok || declared.error.kind !== "unknownSeat") {
        return raw;
      }
      return undefined;
    },
  });
}
