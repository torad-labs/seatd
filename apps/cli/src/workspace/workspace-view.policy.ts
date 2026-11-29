import type {
  Workspace,
  WorkspaceNode,
  WorkspacePane,
  WorkspaceSplit,
  WorkspaceWindow,
} from "@seatd/protocol/workspace.types";
import { type WorkspaceGeometry, workspaceGeometry } from "@seatd/protocol/workspace-geometry";

interface WorkspaceSelection {
  readonly windowId: string;
  readonly paneId: string;
  readonly isZoomed: boolean;
}
function panesOf(node: WorkspaceNode): readonly WorkspacePane[] {
  if (node.kind === "pane") {
    return [node];
  }
  return [...panesOf(node.first), ...panesOf(node.second)];
}
function windowOf(workspace: Workspace, selection: WorkspaceSelection): WorkspaceWindow {
  const window =
    workspace.windows.find((candidate) => candidate.id === selection.windowId) ?? workspace.windows[0];
  if (window === undefined) {
    throw new Error("workspace has no windows");
  }
  return window;
}
function reconcileSelection(
  workspace: Workspace,
  selection?: {
    readonly windowId?: string | undefined;
    readonly paneId?: string | undefined;
    readonly isZoomed?: boolean | undefined;
  },
): WorkspaceSelection {
  const window =
    workspace.windows.find((candidate) => candidate.id === selection?.windowId) ??
    workspace.windows.find((candidate) => candidate.name === selection?.windowId) ??
    workspace.windows[0];
  if (window === undefined) {
    throw new Error("workspace has no windows");
  }
  const panes = panesOf(window.root);
  const pane =
    panes.find((candidate) => candidate.id === selection?.paneId) ??
    panes.find((candidate) => candidate.seat === selection?.paneId) ??
    panes[0];
  if (pane === undefined) {
    throw new Error("workspace has no panes");
  }
  return { windowId: window.id, paneId: pane.id, isZoomed: selection?.isZoomed ?? false };
}
function initialSelection(
  workspace: Workspace,
  requested: { readonly windowId: string | undefined; readonly paneId: string | undefined },
): WorkspaceSelection {
  const selection = reconcileSelection(workspace, requested);
  const window = windowOf(workspace, selection);
  if (
    requested.windowId !== undefined &&
    requested.windowId !== window.id &&
    requested.windowId !== window.name
  ) {
    throw new Error(`unknown workspace window ${requested.windowId}`);
  }
  const pane = panesOf(window.root).find((candidate) => candidate.id === selection.paneId);
  if (requested.paneId !== undefined && requested.paneId !== pane?.id && requested.paneId !== pane?.seat) {
    throw new Error(`unknown pane ${requested.paneId} in window ${window.name}`);
  }
  return selection;
}
function geometryOf(input: {
  readonly workspace: Workspace;
  readonly selection: WorkspaceSelection;
  readonly cols: number;
  readonly rows: number;
}): WorkspaceGeometry {
  const window = windowOf(input.workspace, input.selection);
  const geometry = workspaceGeometry(window.root, { cols: input.cols, rows: input.rows });
  if (!(geometry.isCompact || input.selection.isZoomed)) {
    return geometry;
  }
  const pane = panesOf(window.root).find((candidate) => candidate.id === input.selection.paneId);
  if (pane === undefined) {
    return { isCompact: true, panes: [], dividers: [] };
  }
  return {
    isCompact: true,
    panes: [{ paneId: pane.id, seat: pane.seat, x: 0, y: 0, cols: input.cols, rows: input.rows }],
    dividers: [],
  };
}
function nearestSplit(input: {
  readonly node: WorkspaceNode;
  readonly paneId: string;
  readonly axis?: WorkspaceSplit["axis"];
}): WorkspaceSplit | undefined {
  const { node, paneId, axis } = input;
  if (node.kind === "pane") {
    return undefined;
  }
  const child = [node.first, node.second].find((candidate) =>
    panesOf(candidate).some((pane) => pane.id === paneId),
  );
  if (child === undefined) {
    return undefined;
  }
  const found = nearestSplit({ ...input, node: child });
  if (found !== undefined) {
    return found;
  }
  if (axis === undefined || axis === node.axis) {
    return node;
  }
  return undefined;
}
function isToward(direction: string, delta: { readonly x: number; readonly y: number }): boolean {
  switch (direction) {
    case "h":
      return delta.x < 0;
    case "l":
      return delta.x > 0;
    case "k":
      return delta.y < 0;
    default:
      return delta.y > 0;
  }
}
function moveFocus(input: {
  readonly selection: WorkspaceSelection;
  readonly workspace: Workspace;
  readonly geometry: WorkspaceGeometry;
  readonly direction: string;
}): WorkspaceSelection {
  const panes = panesOf(windowOf(input.workspace, input.selection).root);
  const index = panes.findIndex((pane) => pane.id === input.selection.paneId);
  let paneId: string | undefined;
  if (input.direction === "o" || input.direction === "O") {
    let step = 1;
    if (input.direction === "O") {
      step = panes.length - 1;
    }
    paneId = panes[(index + step) % panes.length]?.id;
  } else {
    const active = input.geometry.panes.find((pane) => pane.paneId === input.selection.paneId);
    if (active !== undefined) {
      const x = active.x + active.cols / 2;
      const y = active.y + active.rows / 2;
      const candidates = input.geometry.panes.filter((pane) => {
        const dx = pane.x + pane.cols / 2 - x;
        const dy = pane.y + pane.rows / 2 - y;
        return isToward(input.direction, { x: dx, y: dy });
      });
      candidates.sort(
        (a, b) =>
          Math.hypot(a.x + a.cols / 2 - x, a.y + a.rows / 2 - y) -
          Math.hypot(b.x + b.cols / 2 - x, b.y + b.rows / 2 - y),
      );
      paneId = candidates[0]?.paneId;
    }
  }
  return { ...input.selection, paneId: paneId ?? input.selection.paneId };
}

const WINDOW_KEY = /^[1-8]$/u;
function navigateWorkspace(input: {
  readonly selection: WorkspaceSelection;
  readonly workspace: Workspace;
  readonly geometry: WorkspaceGeometry;
  readonly key: string;
}): WorkspaceSelection | undefined {
  const { selection, workspace, key } = input;
  if ("oOhjkl".includes(key)) {
    return moveFocus({ ...input, direction: key });
  }
  if (key === "z") {
    return { ...selection, isZoomed: !selection.isZoomed };
  }
  if (!(key === "n" || key === "p" || WINDOW_KEY.test(key))) {
    return undefined;
  }
  const { windows } = workspace;
  const current = windows.findIndex((candidate) => candidate.id === selection.windowId);
  let index = Number(key) - 1;
  if (key === "n") {
    index = (current + 1) % windows.length;
  }
  if (key === "p") {
    index = (current + windows.length - 1) % windows.length;
  }
  return reconcileSelection(workspace, { windowId: windows[index]?.id });
}

function workspaceTerminalSize(size: { readonly cols: number; readonly rows: number } | undefined): {
  readonly cols: number;
  readonly rows: number;
} {
  const maxSide = 1000;
  const defaultCols = 80;
  const defaultRows = 24;
  return {
    cols: Math.max(1, Math.min(maxSide, size?.cols ?? defaultCols)),
    rows: Math.max(1, Math.min(maxSide, size?.rows ?? defaultRows)),
  };
}

export type { WorkspaceSelection };
export {
  geometryOf,
  initialSelection,
  navigateWorkspace,
  nearestSplit,
  panesOf,
  reconcileSelection,
  windowOf,
  workspaceTerminalSize,
};
