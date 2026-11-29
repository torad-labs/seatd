import type { Workspace, WorkspaceNode, WorkspaceWindow } from "@seatd/protocol/workspace.types";

/** A seat's rename, as the panes that show it follow it (33-session-names.md section 5). */
interface SeatRename {
  readonly from: string;
  readonly to: string;
}

function nodeRenamed(node: WorkspaceNode, rename: SeatRename): WorkspaceNode {
  if (node.kind === "pane") {
    if (node.seat !== rename.from) {
      return node;
    }
    return { ...node, seat: rename.to };
  }
  return { ...node, first: nodeRenamed(node.first, rename), second: nodeRenamed(node.second, rename) };
}

function windowsRenamed(windows: readonly WorkspaceWindow[], rename: SeatRename): readonly WorkspaceWindow[] {
  return windows.map((window) => ({ ...window, root: nodeRenamed(window.root, rename) }));
}

function showsSeat(node: WorkspaceNode, seat: string): boolean {
  if (node.kind === "pane") {
    return node.seat === seat;
  }
  return showsSeat(node.first, seat) || showsSeat(node.second, seat);
}

/**
 * The workspace with every pane that shows `from` showing `to`, at its next revision, or undefined when no pane of it,
 * in its windows or its saved layouts, shows `from`.
 */
export function workspaceWithSeatRenamed(workspace: Workspace, rename: SeatRename): Workspace | undefined {
  const windows = [...workspace.windows, ...workspace.layouts.flatMap((layout) => layout.windows)];
  if (!windows.some((window) => showsSeat(window.root, rename.from))) {
    return undefined;
  }
  return {
    ...workspace,
    revision: workspace.revision + 1,
    windows: windowsRenamed(workspace.windows, rename),
    layouts: workspace.layouts.map((layout) => ({
      ...layout,
      windows: windowsRenamed(layout.windows, rename),
    })),
  };
}
