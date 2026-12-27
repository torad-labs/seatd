import { malformed, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import {
  parseWorkspaceCreate,
  parseWorkspaceDelete,
  parseWorkspaceEdit,
  type WorkspaceCreateArguments,
  type WorkspaceDeleteArguments,
  type WorkspaceEditArguments,
} from "@seatd/protocol/verb-workspace";
import type { Workspace, WorkspaceSummary } from "@seatd/protocol/workspace.types";
import { editWorkspace } from "@seatd/protocol/workspace-edit";
import { readWorkspace, workspaceSeats } from "@seatd/protocol/workspace-reader";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { WorkspaceRepository } from "./workspace.repository.ts";
import { workspaceWithSeatNames } from "./workspace-panes.service.ts";

interface WorkspacesService {
  list(): readonly WorkspaceSummary[];
  get(id: string): ParseResult<Workspace>;
  create(args: WorkspaceCreateArguments): ParseResult<Workspace>;
  edit(args: WorkspaceEditArguments): ParseResult<Workspace>;
  remove(args: WorkspaceDeleteArguments): ParseResult<boolean>;
}
interface WorkspacesServiceDeps {
  readonly repository: WorkspaceRepository;
  readonly ids: Pick<IdSource, "uuid">;
  /**
   * What the seat a name reaches is called now, for a live or exited seat or a durable declaration, and undefined for
   * a name that reaches none; workspace structure never creates authority.
   */
  knownNameOf(seat: string): string | undefined;
}
/**
 * The workspace with each pane's seat called what it is called now. A running renamed seat still answers to the name
 * it was launched under, but `list` and every event name it by its new one, which a viewer matches its panes by.
 */
function withCurrentNames(deps: WorkspacesServiceDeps, workspace: Workspace): Workspace {
  return workspaceWithSeatNames(workspace, (seat) => deps.knownNameOf(seat) ?? seat);
}
function seatRefusal(deps: WorkspacesServiceDeps, workspace: Workspace): ParseResult<Workspace> {
  const seats = [
    ...workspaceSeats(workspace.windows),
    ...workspace.layouts.flatMap((layout) => workspaceSeats(layout.windows)),
  ];
  for (const seat of seats) {
    if (deps.knownNameOf(seat) === undefined) {
      return malformed("workspace references an unknown or invalid seat");
    }
  }
  return ok(workspace);
}
function store(
  deps: WorkspacesServiceDeps,
  request: { readonly workspace: Workspace; readonly expectedRevision: number | null },
): ParseResult<Workspace> {
  const { expectedRevision } = request;
  const workspace = withCurrentNames(deps, request.workspace);
  const saved = deps.repository.put({ workspace, expectedRevision });
  switch (saved) {
    case "saved":
      return ok(workspace);
    case "conflict":
      return malformed("workspace revision conflict; reload before editing");
    case "nameTaken":
      return malformed("workspace name already exists");
    case "limit":
      return malformed("workspace count limit reached");
    default: {
      const unreachable: never = saved;
      throw new Error(`unknown workspace storage result ${unreachable}`);
    }
  }
}

function getWorkspace(deps: WorkspacesServiceDeps, id: string): ParseResult<Workspace> {
  const row = deps.repository.get(id);
  if (row === undefined) {
    return malformed("workspace does not exist");
  }
  return ok(withCurrentNames(deps, row));
}
function currentWorkspace(
  deps: WorkspacesServiceDeps,
  args: WorkspaceDeleteArguments,
): ParseResult<Workspace> {
  const row = getWorkspace(deps, args.workspaceId);
  if (row.ok && row.value.revision !== args.expectedRevision) {
    return malformed(`workspace revision conflict; current revision is ${row.value.revision}`);
  }
  return row;
}
function createWorkspace(
  deps: WorkspacesServiceDeps,
  given: WorkspaceCreateArguments,
): ParseResult<Workspace> {
  const parsed = parseWorkspaceCreate(given);
  if (!parsed.ok) {
    return parsed;
  }
  const args = parsed.value;
  const workspace = readWorkspace({
    id: deps.ids.uuid(),
    name: args.name,
    revision: 1,
    windows: [
      {
        id: deps.ids.uuid(),
        name: args.windowName,
        root: { kind: "pane", id: deps.ids.uuid(), seat: args.seat },
      },
    ],
    layouts: [],
  });
  if (!workspace.ok) {
    return workspace;
  }
  const checked = seatRefusal(deps, workspace.value);
  if (!checked.ok) {
    return checked;
  }
  return store(deps, { workspace: checked.value, expectedRevision: null });
}
function checkEditedSeats(
  deps: WorkspacesServiceDeps,
  request: { readonly workspace: Workspace; readonly edit: WorkspaceEditArguments["edit"] },
): ParseResult<Workspace> {
  const { workspace, edit } = request;
  if ((edit.kind === "newWindow" || edit.kind === "splitPane") && deps.knownNameOf(edit.seat) === undefined) {
    return malformed("workspace references an unknown or invalid seat");
  }
  if (edit.kind === "restoreLayout") {
    for (const seat of workspaceSeats(workspace.windows)) {
      if (deps.knownNameOf(seat) === undefined) {
        return malformed("saved layout references an unknown seat; declare or start it explicitly first");
      }
    }
  }
  return ok(workspace);
}
function updateWorkspace(deps: WorkspacesServiceDeps, given: WorkspaceEditArguments): ParseResult<Workspace> {
  const parsed = parseWorkspaceEdit(given);
  if (!parsed.ok) {
    return parsed;
  }
  const args = parsed.value;
  const row = currentWorkspace(deps, args);
  if (!row.ok) {
    return row;
  }
  const edited = editWorkspace(row.value, {
    edit: args.edit,
    ids: { windowId: deps.ids.uuid(), paneId: deps.ids.uuid(), splitId: deps.ids.uuid() },
  });
  if (!edited.ok) {
    return edited;
  }
  const checked = checkEditedSeats(deps, { workspace: edited.value, edit: args.edit });
  if (!checked.ok) {
    return checked;
  }
  return store(deps, { workspace: checked.value, expectedRevision: args.expectedRevision });
}
function removeWorkspace(deps: WorkspacesServiceDeps, given: WorkspaceDeleteArguments): ParseResult<boolean> {
  const parsed = parseWorkspaceDelete(given);
  if (!parsed.ok) {
    return parsed;
  }
  const args = parsed.value;
  const row = currentWorkspace(deps, args);
  if (!row.ok) {
    return row;
  }
  if (deps.repository.remove({ id: args.workspaceId, expectedRevision: args.expectedRevision })) {
    return ok(true);
  }
  return malformed("workspace revision conflict; reload before deleting");
}
/** Synchronous operations keep validation and atomic CAS in one authorized dispatch turn. */
function createWorkspacesService(deps: WorkspacesServiceDeps): WorkspacesService {
  return {
    list: (): readonly WorkspaceSummary[] =>
      deps.repository.list().map((row) => ({
        id: row.id,
        name: row.name,
        revision: row.revision,
        windowCount: row.windows.length,
      })),
    get: (id: string): ParseResult<Workspace> => getWorkspace(deps, id),
    create: (args: WorkspaceCreateArguments): ParseResult<Workspace> => createWorkspace(deps, args),
    edit: (args: WorkspaceEditArguments): ParseResult<Workspace> => updateWorkspace(deps, args),
    remove: (args: WorkspaceDeleteArguments): ParseResult<boolean> => removeWorkspace(deps, args),
  };
}

export type { WorkspacesService, WorkspacesServiceDeps };
export { createWorkspacesService };
