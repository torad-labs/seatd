import type { Workspace, WorkspaceNode, WorkspaceWindow } from "@seatd/protocol/workspace.types";
import { workspaceSeats } from "@seatd/protocol/workspace-reader";

type SeatNaming = (seat: string) => string;

/** A seat's rename, as the panes that show it follow it (docs/architecture.md section 5). */
interface SeatRename {
  /** The names panes may hold the seat by until now: the one it had, and the one its process was launched under. */
  readonly from: readonly string[];
  readonly to: string;
}

function nodeNamed(node: WorkspaceNode, nameOf: SeatNaming): WorkspaceNode {
  if (node.kind === "pane") {
    return { ...node, seat: nameOf(node.seat) };
  }
  return { ...node, first: nodeNamed(node.first, nameOf), second: nodeNamed(node.second, nameOf) };
}

function windowsNamed(windows: readonly WorkspaceWindow[], nameOf: SeatNaming): readonly WorkspaceWindow[] {
  return windows.map((window) => ({ ...window, root: nodeNamed(window.root, nameOf) }));
}

/** The workspace with every pane's seat, in its windows and its saved layouts, called what `nameOf` calls it. */
export function workspaceWithSeatNames(workspace: Workspace, nameOf: SeatNaming): Workspace {
  return {
    ...workspace,
    windows: windowsNamed(workspace.windows, nameOf),
    layouts: workspace.layouts.map((layout) => ({
      ...layout,
      windows: windowsNamed(layout.windows, nameOf),
    })),
  };
}

/**
 * The workspace with every pane that shows a name of `from` showing `to`, at its next revision, or undefined when no
 * pane of it, in its windows or its saved layouts, has another name to take.
 */
export function workspaceWithSeatRenamed(workspace: Workspace, rename: SeatRename): Workspace | undefined {
  const old = new Set(rename.from.filter((name) => name !== rename.to));
  const windows = [...workspace.windows, ...workspace.layouts.flatMap((layout) => layout.windows)];
  if (!workspaceSeats(windows).some((seat) => old.has(seat))) {
    return undefined;
  }
  const renamed = workspaceWithSeatNames(workspace, (seat) => {
    if (old.has(seat)) {
      return rename.to;
    }
    return seat;
  });
  return { ...renamed, revision: workspace.revision + 1 };
}
