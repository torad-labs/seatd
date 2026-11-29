import type { WorkspaceNode } from "./workspace.types.ts";

interface WorkspaceRect {
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}
interface WorkspacePaneRect extends WorkspaceRect {
  readonly paneId: string;
  readonly seat: string;
}
interface WorkspaceDividerRect extends WorkspaceRect {
  readonly splitId: string;
  readonly axis: "horizontal" | "vertical";
}
interface WorkspaceGeometry {
  /** If true, the viewer should present its focused pane at full size and keep navigation available. */
  readonly isCompact: boolean;
  readonly panes: readonly WorkspacePaneRect[];
  readonly dividers: readonly WorkspaceDividerRect[];
}
interface WorkspaceGeometryOptions {
  readonly cols: number;
  readonly rows: number;
  readonly minCols?: number;
  readonly minRows?: number;
}
const DEFAULT_MIN_COLS = 12;
const DEFAULT_MIN_ROWS = 4;
/** The fewest columns and rows the node needs, each pane taking `size` and each divider one cell. */
function minimum(
  node: WorkspaceNode,
  size: {
    readonly cols: number;
    readonly rows: number;
  },
): {
  readonly cols: number;
  readonly rows: number;
} {
  if (node.kind === "pane") {
    return size;
  }
  const first = minimum(node.first, size);
  const second = minimum(node.second, size);
  if (node.axis === "horizontal") {
    return { cols: first.cols + second.cols + 1, rows: Math.max(first.rows, second.rows) };
  }
  return { cols: Math.max(first.cols, second.cols), rows: first.rows + second.rows + 1 };
}
/** Integer cell rectangles with one separator cell, no overlap, and subtree-aware minimum sizes. */
function workspaceGeometry(root: WorkspaceNode, options: WorkspaceGeometryOptions): WorkspaceGeometry {
  const minCols = options.minCols ?? DEFAULT_MIN_COLS;
  const minRows = options.minRows ?? DEFAULT_MIN_ROWS;
  const values = [options.cols, options.rows, minCols, minRows];
  if (values.some((value) => !Number.isSafeInteger(value) || value < 1)) {
    return { isCompact: true, panes: [], dividers: [] };
  }
  const required = minimum(root, { cols: minCols, rows: minRows });
  if (options.cols < required.cols || options.rows < required.rows) {
    return { isCompact: true, panes: [], dividers: [] };
  }
  const panes: WorkspacePaneRect[] = [];
  const dividers: WorkspaceDividerRect[] = [];
  function place(node: WorkspaceNode, rect: WorkspaceRect): void {
    if (node.kind === "pane") {
      panes.push({ ...rect, paneId: node.id, seat: node.seat });
      return;
    }
    const firstMin = minimum(node.first, { cols: minCols, rows: minRows });
    const secondMin = minimum(node.second, { cols: minCols, rows: minRows });
    if (node.axis === "horizontal") {
      const available = rect.cols - 1;
      const cols = Math.max(
        firstMin.cols,
        Math.min(available - secondMin.cols, Math.round(available * node.ratio)),
      );
      place(node.first, { ...rect, cols });
      dividers.push({ ...rect, x: rect.x + cols, cols: 1, splitId: node.id, axis: node.axis });
      place(node.second, { ...rect, x: rect.x + cols + 1, cols: available - cols });
    } else {
      const available = rect.rows - 1;
      const rows = Math.max(
        firstMin.rows,
        Math.min(available - secondMin.rows, Math.round(available * node.ratio)),
      );
      place(node.first, { ...rect, rows });
      dividers.push({ ...rect, y: rect.y + rows, rows: 1, splitId: node.id, axis: node.axis });
      place(node.second, { ...rect, y: rect.y + rows + 1, rows: available - rows });
    }
  }
  place(root, { x: 0, y: 0, cols: options.cols, rows: options.rows });
  return { isCompact: false, panes, dividers };
}
/** Mouse coordinates are pane-local and one-based on the PTY wire; divider hits never target input. */
function workspacePointer(
  geometry: WorkspaceGeometry,
  point: {
    readonly x: number;
    readonly y: number;
  },
):
  | {
      readonly paneId: string;
      readonly seat: string;
      readonly col: number;
      readonly row: number;
    }
  | undefined {
  const pane = geometry.panes.find(
    (rect) =>
      point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.cols && point.y < rect.y + rect.rows,
  );
  if (pane === undefined) {
    return undefined;
  }
  return {
    paneId: pane.paneId,
    seat: pane.seat,
    col: Math.floor(point.x - pane.x) + 1,
    row: Math.floor(point.y - pane.y) + 1,
  };
}

export type {
  WorkspaceDividerRect,
  WorkspaceGeometry,
  WorkspaceGeometryOptions,
  WorkspacePaneRect,
  WorkspaceRect,
};
export { minimum as workspaceMinimum, workspaceGeometry, workspacePointer };
