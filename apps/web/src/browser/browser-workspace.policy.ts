import type {
  Workspace,
  WorkspaceNode,
  WorkspacePane,
  WorkspaceSplit,
  WorkspaceWindow,
} from "@seatd/protocol/workspace.types";

const DIVIDER_WIDTH = 4;

export interface BrowserWorkspaceSelection {
  readonly windowId: string | undefined;
  readonly paneId: string | undefined;
}

export function workspacePanes(node: WorkspaceNode): readonly WorkspacePane[] {
  if (node.kind === "pane") {
    return [node];
  }
  return [...workspacePanes(node.first), ...workspacePanes(node.second)];
}

/** The views a window shows, in the order its pane list numbers them. */
export function workspacePaneViews<View>(
  root: WorkspaceNode,
  views: ReadonlyMap<string, View>,
): ReadonlyMap<string, View> {
  const shown = new Map<string, View>();
  for (const { id } of workspacePanes(root)) {
    const view = views.get(id);
    if (view !== undefined) {
      shown.set(id, view);
    }
  }
  return shown;
}

export function workspaceWindow(
  workspace: Workspace,
  windowId: string | undefined,
): WorkspaceWindow | undefined {
  return workspace.windows.find((window) => window.id === windowId) ?? workspace.windows[0];
}

export function reconcileWorkspaceSelection(
  workspace: Workspace,
  selection: BrowserWorkspaceSelection,
): BrowserWorkspaceSelection {
  const window = workspaceWindow(workspace, selection.windowId);
  if (window === undefined) {
    return { windowId: undefined, paneId: undefined };
  }
  const panes = workspacePanes(window.root);
  return {
    windowId: window.id,
    paneId: panes.find((pane) => pane.id === selection.paneId)?.id ?? panes[0]?.id,
  };
}

export function workspaceParentSplit(node: WorkspaceNode, paneId: string): WorkspaceSplit | undefined {
  if (node.kind === "pane") {
    return undefined;
  }
  if (
    (node.first.kind === "pane" && node.first.id === paneId) ||
    (node.second.kind === "pane" && node.second.id === paneId)
  ) {
    return node;
  }
  return workspaceParentSplit(node.first, paneId) ?? workspaceParentSplit(node.second, paneId);
}

/** Compact mode follows usable terminal rectangles, including headers, rather than shrinking every pane. */
export function workspaceMinimum(node: WorkspaceNode): { width: number; height: number } {
  if (node.kind === "pane") {
    return { width: 250, height: 160 };
  }
  const first = workspaceMinimum(node.first);
  const second = workspaceMinimum(node.second);
  if (node.axis === "horizontal") {
    return {
      width: first.width + second.width + DIVIDER_WIDTH,
      height: Math.max(first.height, second.height),
    };
  }
  return { width: Math.max(first.width, second.width), height: first.height + second.height + DIVIDER_WIDTH };
}
