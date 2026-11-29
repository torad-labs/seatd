import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  WORKSPACE_LIMITS,
  type Workspace,
  type WorkspaceLayout,
  type WorkspaceNode,
  type WorkspaceWindow,
} from "./workspace.types.ts";

const UNSAFE_TEXT = /[\p{Cc}\p{Cs}]/u;
function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function workspaceObject(value: JsonValue | undefined): JsonObject | undefined {
  if (isObject(value)) {
    return value;
  }
  return undefined;
}
/** Names and IDs cannot carry terminal control codes or unpaired surrogates. */
function isWorkspaceText(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= WORKSPACE_LIMITS.textLength &&
    !UNSAFE_TEXT.test(value)
  );
}
function isWorkspaceRatio(value: JsonValue | undefined): value is number {
  return (
    typeof value === "number" && value >= WORKSPACE_LIMITS.minRatio && value <= WORKSPACE_LIMITS.maxRatio
  );
}
function isWorkspaceRevision(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
interface TreeBudget {
  readonly ids: Set<string>;
  panes: number;
}
function readNode(
  value: JsonValue | undefined,
  state: { readonly budget: TreeBudget; readonly depth: number },
): WorkspaceNode | undefined {
  const { budget, depth } = state;
  const shape = workspaceObject(value);
  if (
    shape === undefined ||
    !isWorkspaceText(shape.id) ||
    depth > WORKSPACE_LIMITS.depth ||
    budget.ids.has(shape.id)
  ) {
    return undefined;
  }
  budget.ids.add(shape.id);
  if (shape.kind === "pane" && isWorkspaceText(shape.seat)) {
    budget.panes += 1;
    if (budget.panes <= WORKSPACE_LIMITS.panes) {
      return { kind: "pane", id: shape.id, seat: shape.seat };
    }
    return undefined;
  }
  if (
    shape.kind !== "split" ||
    (shape.axis !== "horizontal" && shape.axis !== "vertical") ||
    !isWorkspaceRatio(shape.ratio)
  ) {
    return undefined;
  }
  const first = readNode(shape.first, { budget, depth: depth + 1 });
  const second = readNode(shape.second, { budget, depth: depth + 1 });
  if (first === undefined || second === undefined) {
    return undefined;
  }
  return { kind: "split", id: shape.id, axis: shape.axis, ratio: shape.ratio, first, second };
}
function readWindows(value: JsonValue | undefined): readonly WorkspaceWindow[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > WORKSPACE_LIMITS.windows) {
    return undefined;
  }
  const budget: TreeBudget = { ids: new Set(), panes: 0 };
  const names = new Set<string>();
  const windows: WorkspaceWindow[] = [];
  for (const entry of value) {
    const shape = workspaceObject(entry);
    if (
      shape === undefined ||
      !isWorkspaceText(shape.id) ||
      !isWorkspaceText(shape.name) ||
      budget.ids.has(shape.id) ||
      names.has(shape.name)
    ) {
      return undefined;
    }
    budget.ids.add(shape.id);
    names.add(shape.name);
    const root = readNode(shape.root, { budget, depth: 0 });
    if (root === undefined) {
      return undefined;
    }
    windows.push({ id: shape.id, name: shape.name, root });
  }
  return windows;
}
/** A bounded decoder also used at the persistence boundary; malformed stored structure never becomes authority. */
function readWorkspace(value: JsonValue): ParseResult<Workspace> {
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > WORKSPACE_LIMITS.bytes) {
    return malformed("workspace exceeds its metadata byte limit");
  }
  const shape = workspaceObject(value);
  if (
    shape === undefined ||
    !isWorkspaceText(shape.id) ||
    !isWorkspaceText(shape.name) ||
    !isWorkspaceRevision(shape.revision)
  ) {
    return malformed("workspace requires id, name and a positive safe revision");
  }
  const windows = readWindows(shape.windows);
  if (
    windows === undefined ||
    !Array.isArray(shape.layouts) ||
    shape.layouts.length > WORKSPACE_LIMITS.layouts
  ) {
    return malformed("workspace has invalid or excessive windows, panes or layouts");
  }
  const layouts: WorkspaceLayout[] = [];
  for (const entry of shape.layouts) {
    const layout = workspaceObject(entry);
    const saved = readWindows(layout?.windows);
    if (
      layout === undefined ||
      !isWorkspaceText(layout.name) ||
      saved === undefined ||
      layouts.some((row) => row.name === layout.name)
    ) {
      return malformed("workspace has an invalid or duplicate saved layout");
    }
    layouts.push({ name: layout.name, windows: saved });
  }
  return ok({ id: shape.id, name: shape.name, revision: shape.revision, windows, layouts });
}
function workspaceSeats(windows: readonly WorkspaceWindow[]): readonly string[] {
  const seats = new Set<string>();
  function visit(node: WorkspaceNode): void {
    if (node.kind === "pane") {
      seats.add(node.seat);
    } else {
      visit(node.first);
      visit(node.second);
    }
  }
  for (const window of windows) {
    visit(window.root);
  }
  return [...seats];
}

export {
  isWorkspaceRatio,
  isWorkspaceRevision,
  isWorkspaceText,
  readWorkspace,
  workspaceObject,
  workspaceSeats,
};
