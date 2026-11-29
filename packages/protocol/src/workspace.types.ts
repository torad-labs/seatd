import type { JsonObject } from "./json-value.types.ts";

/** Shared durable structure. Focus, selected window and viewport dimensions are viewer state. */
interface WorkspacePane extends JsonObject {
  readonly kind: "pane";
  readonly id: string;
  readonly seat: string;
}
interface WorkspaceSplit extends JsonObject {
  readonly kind: "split";
  readonly id: string;
  /** Horizontal divides left/right; vertical divides top/bottom. */
  readonly axis: "horizontal" | "vertical";
  readonly ratio: number;
  readonly first: WorkspaceNode;
  readonly second: WorkspaceNode;
}
type WorkspaceNode = WorkspacePane | WorkspaceSplit;
interface WorkspaceWindow extends JsonObject {
  readonly id: string;
  readonly name: string;
  readonly root: WorkspaceNode;
}
interface WorkspaceLayout extends JsonObject {
  readonly name: string;
  readonly windows: readonly WorkspaceWindow[];
}
interface Workspace extends JsonObject {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly windows: readonly WorkspaceWindow[];
  readonly layouts: readonly WorkspaceLayout[];
}
interface WorkspaceSummary extends JsonObject {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly windowCount: number;
}
type WorkspaceEdit =
  | {
      readonly kind: "renameWorkspace";
      readonly name: string;
    }
  | {
      readonly kind: "newWindow";
      readonly name: string;
      readonly seat: string;
    }
  | {
      readonly kind: "renameWindow";
      readonly windowId: string;
      readonly name: string;
    }
  | {
      readonly kind: "closeWindow";
      readonly windowId: string;
    }
  | {
      readonly kind: "splitPane";
      readonly paneId: string;
      readonly seat: string;
      readonly axis: WorkspaceSplit["axis"];
      readonly ratio: number;
    }
  | {
      readonly kind: "resizePane";
      readonly splitId: string;
      readonly ratio: number;
    }
  | {
      readonly kind: "closePane";
      readonly paneId: string;
    }
  | {
      readonly kind: "saveLayout";
      readonly name: string;
    }
  | {
      readonly kind: "restoreLayout";
      readonly name: string;
    }
  | {
      readonly kind: "deleteLayout";
      readonly name: string;
    };
interface WorkspaceLimits {
  readonly workspaces: number;
  readonly windows: number;
  readonly panes: number;
  readonly layouts: number;
  readonly depth: number;
  readonly textLength: number;
  readonly bytes: number;
  readonly minRatio: number;
  readonly maxRatio: number;
  /** Where a new split puts its divider when the caller names no ratio: an even split. */
  readonly defaultRatio: number;
}
const WORKSPACE_LIMITS: WorkspaceLimits = Object.freeze({
  workspaces: 64,
  windows: 8,
  panes: 32,
  layouts: 8,
  depth: 16,
  textLength: 80,
  bytes: 131_072,
  minRatio: 0.1,
  maxRatio: 0.9,
  defaultRatio: 0.5,
});

export type {
  Workspace,
  WorkspaceEdit,
  WorkspaceLayout,
  WorkspaceNode,
  WorkspacePane,
  WorkspaceSplit,
  WorkspaceSummary,
  WorkspaceWindow,
};
export { WORKSPACE_LIMITS };
