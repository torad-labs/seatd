import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import type { Workspace, WorkspaceEdit, WorkspaceNode, WorkspaceWindow } from "./workspace.types.ts";
import { readWorkspace } from "./workspace-reader.ts";

interface WorkspaceEditIds {
  readonly windowId: string;
  readonly paneId: string;
  readonly splitId: string;
}
interface TreeEdit {
  readonly node: WorkspaceNode | undefined;
  readonly isFound: boolean;
}
function editTree(
  node: WorkspaceNode,
  request: { readonly edit: WorkspaceEdit; readonly ids: WorkspaceEditIds },
): TreeEdit {
  const { edit, ids } = request;
  if (edit.kind === "resizePane" && edit.splitId === node.id && node.kind === "split") {
    return { node: { ...node, ratio: edit.ratio }, isFound: true };
  }
  if (node.kind === "pane") {
    if (edit.kind === "closePane" && edit.paneId === node.id) {
      return { node: undefined, isFound: true };
    }
    if (edit.kind === "splitPane" && edit.paneId === node.id) {
      return {
        node: {
          kind: "split",
          id: ids.splitId,
          axis: edit.axis,
          ratio: edit.ratio,
          first: node,
          second: { kind: "pane", id: ids.paneId, seat: edit.seat },
        },
        isFound: true,
      };
    }
    return { node, isFound: false };
  }
  const first = editTree(node.first, request);
  const second = editTree(node.second, request);
  if (!(first.isFound || second.isFound)) {
    return { node, isFound: false };
  }
  if (first.node === undefined || second.node === undefined) {
    return { node: first.node ?? second.node, isFound: true };
  }
  return { node: { ...node, first: first.node, second: second.node }, isFound: true };
}
function treeWindows(
  workspace: Workspace,
  request: { readonly edit: WorkspaceEdit; readonly ids: WorkspaceEditIds },
): ParseResult<readonly WorkspaceWindow[]> {
  let isFound = false;
  const windows: WorkspaceWindow[] = [];
  for (const window of workspace.windows) {
    const changed = editTree(window.root, request);
    isFound ||= changed.isFound;
    if (changed.node === undefined) {
      return malformed("cannot close a window's last pane; close its window explicitly");
    }
    windows.push({ ...window, root: changed.node });
  }
  if (isFound) {
    return ok(windows);
  }
  return malformed("workspace pane or split does not exist");
}
function changeWindow(
  workspace: Workspace,
  edit: Extract<WorkspaceEdit, { readonly kind: "renameWindow" | "closeWindow" }>,
): ParseResult<readonly WorkspaceWindow[]> {
  if (!workspace.windows.some((window) => window.id === edit.windowId)) {
    return malformed("workspace window does not exist");
  }
  if (edit.kind === "closeWindow") {
    return ok(workspace.windows.filter((window) => window.id !== edit.windowId));
  }
  return ok(
    workspace.windows.map((window) => {
      if (window.id === edit.windowId) {
        return { ...window, name: edit.name };
      }
      return window;
    }),
  );
}
function changeLayout(
  workspace: Workspace,
  edit: Extract<WorkspaceEdit, { readonly kind: "saveLayout" | "restoreLayout" | "deleteLayout" }>,
): ParseResult<Workspace> {
  if (edit.kind === "saveLayout") {
    return readWorkspace({
      ...workspace,
      layouts: [
        ...workspace.layouts.filter((saved) => saved.name !== edit.name),
        { name: edit.name, windows: workspace.windows },
      ],
    });
  }
  const layout = workspace.layouts.find((row) => row.name === edit.name);
  if (layout === undefined) {
    return malformed("workspace layout does not exist");
  }
  if (edit.kind === "restoreLayout") {
    return readWorkspace({ ...workspace, windows: layout.windows });
  }
  return readWorkspace({ ...workspace, layouts: workspace.layouts.filter((row) => row.name !== edit.name) });
}
/** Immutable structural edit. IDs come from the caller, and every resulting snapshot is revalidated. */
function editWorkspace(
  workspace: Workspace,
  request: {
    readonly edit: WorkspaceEdit;
    readonly ids: WorkspaceEditIds;
  },
): ParseResult<Workspace> {
  const { edit, ids } = request;
  let changed: Workspace = { ...workspace, revision: workspace.revision + 1 };
  switch (edit.kind) {
    case "renameWorkspace":
      changed = { ...changed, name: edit.name };
      break;
    case "newWindow":
      changed = {
        ...changed,
        windows: [
          ...workspace.windows,
          { id: ids.windowId, name: edit.name, root: { kind: "pane", id: ids.paneId, seat: edit.seat } },
        ],
      };
      break;
    case "renameWindow":
    case "closeWindow": {
      const windows = changeWindow(workspace, edit);
      if (!windows.ok) {
        return windows;
      }
      changed = { ...changed, windows: windows.value };
      break;
    }
    case "splitPane":
    case "resizePane":
    case "closePane": {
      const windows = treeWindows(workspace, request);
      if (!windows.ok) {
        return windows;
      }
      changed = { ...changed, windows: windows.value };
      break;
    }
    default:
      return changeLayout(changed, edit);
  }
  return readWorkspace(changed);
}

export type { WorkspaceEditIds };
export { editWorkspace };
