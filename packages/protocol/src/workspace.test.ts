import { expect, test } from "bun:test";
import type { JsonValue } from "./json-value.types.ts";
import type { ParseResult } from "./protocol-result.ts";
import {
  parseWorkspaceCreate,
  parseWorkspaceEdit,
  readWorkspaceListResult,
  readWorkspaceResult,
} from "./verb-workspace.ts";
import type { Workspace, WorkspaceEdit, WorkspaceNode } from "./workspace.types.ts";
import { WORKSPACE_LIMITS } from "./workspace.types.ts";
import { editWorkspace } from "./workspace-edit.ts";
import { workspaceGeometry, workspacePointer } from "./workspace-geometry.ts";
import { readWorkspace } from "./workspace-reader.ts";

const base: Workspace = {
  id: "workspace",
  name: "work",
  revision: 1,
  windows: [{ id: "window", name: "main", root: { kind: "pane", id: "original", seat: "shell" } }],
  layouts: [],
};
const ids = { paneId: "added", splitId: "split", windowId: "second" };
function accepted<T>(result: ParseResult<T>): T {
  if (!result.ok) {
    throw new Error(result.error.reason);
  }
  return result.value;
}
function change(workspace: Workspace, edit: WorkspaceEdit): Workspace {
  if (edit.kind === "newWindow") {
    return accepted(
      editWorkspace(workspace, {
        edit,
        ids: { windowId: "second", paneId: "window-pane", splitId: "unused" },
      }),
    );
  }
  return accepted(editWorkspace(workspace, { edit, ids }));
}
function split(): Workspace {
  return change(base, {
    kind: "splitPane",
    paneId: "original",
    seat: "editor",
    axis: "horizontal",
    ratio: 0.5,
  });
}
function rootOf(workspace: Workspace): WorkspaceNode {
  const root = workspace.windows[0]?.root;
  if (root === undefined) {
    throw new Error("missing test window");
  }
  return root;
}
function treeWithPanes(count: number, path = "root"): WorkspaceNode {
  if (count === 1) {
    return { kind: "pane", id: path, seat: "shell" };
  }
  const firstCount = Math.floor(count / 2);
  return {
    kind: "split",
    id: path,
    axis: "horizontal",
    ratio: 0.5,
    first: treeWithPanes(firstCount, `${path}-l`),
    second: treeWithPanes(count - firstCount, `${path}-r`),
  };
}
test("split, resize and close preserve the surviving pane identity and leave the input snapshot alone", () => {
  const workspace = split();
  expect(rootOf(base)).toEqual({ kind: "pane", id: "original", seat: "shell" });
  const resized = change(workspace, { kind: "resizePane", splitId: "split", ratio: 0.7 });
  expect(rootOf(resized)).toMatchObject({ id: "split", ratio: 0.7 });
  const closed = change(resized, { kind: "closePane", paneId: "added" });
  expect(rootOf(closed)).toEqual(rootOf(base));
  expect(closed.revision).toBe(resized.revision + 1);
});
test("saved layouts restore window order, split IDs and ratios without altering the saved snapshot", () => {
  const twoWindows = change(split(), { kind: "newWindow", name: "logs", seat: "log" });
  const saved = change(twoWindows, { kind: "saveLayout", name: "daily" });
  const closed = change(saved, { kind: "closeWindow", windowId: "window" });
  const restored = change(closed, { kind: "restoreLayout", name: "daily" });
  expect(restored.windows).toEqual(twoWindows.windows);
  expect(restored.layouts[0]?.windows).toEqual(twoWindows.windows);
  expect(change(restored, { kind: "deleteLayout", name: "daily" }).layouts).toEqual([]);
});
test("refused edits cannot remove the last pane, empty the workspace or allocate a duplicate window", () => {
  const snapshot = structuredClone(base);
  const read = (edit: WorkspaceEdit): ParseResult<Workspace> => editWorkspace(base, { edit, ids });
  const structure = {
    ok: false,
    error: { code: "MALFORMED", reason: "workspace has invalid or excessive windows, panes or layouts" },
  } as const;
  expect(read({ kind: "closePane", paneId: "original" })).toMatchObject({
    ok: false,
    error: { reason: "cannot close a window's last pane; close its window explicitly" },
  });
  expect(read({ kind: "closeWindow", windowId: "window" })).toEqual(structure);
  expect(read({ kind: "newWindow", name: "main", seat: "editor" })).toEqual(structure);
  expect(base).toEqual(snapshot);
});

test("closing a pane leaves stale references invalid, including a pane used as a split", () => {
  const closed = change(split(), { kind: "closePane", paneId: "added" });
  const absent = {
    ok: false,
    error: { code: "MALFORMED", reason: "workspace pane or split does not exist" },
  } as const;
  expect(editWorkspace(closed, { edit: { kind: "closePane", paneId: "added" }, ids })).toEqual(absent);
  for (const splitId of ["original", "split"]) {
    expect(editWorkspace(closed, { edit: { kind: "resizePane", splitId, ratio: 0.5 }, ids })).toEqual(absent);
  }
  expect(editWorkspace(closed, { edit: { kind: "restoreLayout", name: "missing" }, ids })).toMatchObject({
    ok: false,
    error: { reason: "workspace layout does not exist" },
  });
});
test("new fields in valid metadata are tolerated and discarded by the reader", () => {
  expect(
    accepted(readWorkspaceResult({ workspace: { ...base, future: true }, future: true })).workspace,
  ).toEqual(base);
  expect(
    accepted(
      readWorkspaceListResult({
        workspaces: [{ id: base.id, name: base.name, revision: 1, windowCount: 1, future: true }],
      }),
    ).workspaces[0]?.id,
  ).toBe(base.id);
});
test("duplicate IDs, depth, byte count and unsafe revisions are bounded", () => {
  const invalid: readonly JsonValue[] = [
    { ...base, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, windows: [{ id: "original", name: "main", root: rootOf(base) }] },
    { ...base, future: "x".repeat(WORKSPACE_LIMITS.bytes) },
    { ...base, name: "bad\u001b[2J" },
    { ...base, name: "bad\ud800" },
  ];
  for (const value of invalid) {
    expect(readWorkspace(value).ok).toBe(false);
  }
  let deep: WorkspaceNode = { kind: "pane", id: "leaf", seat: "shell" };
  for (let count = 0; count <= WORKSPACE_LIMITS.depth; count += 1) {
    deep = {
      kind: "split",
      id: `split-${count}`,
      axis: "vertical",
      ratio: 0.5,
      first: deep,
      second: { kind: "pane", id: `pane-${count}`, seat: "shell" },
    };
  }
  expect(readWorkspace({ ...base, windows: [{ id: "window", name: "main", root: deep }] }).ok).toBe(false);
});
test("window, total pane and saved-layout limits apply to the complete snapshot", () => {
  const windows = Array.from({ length: WORKSPACE_LIMITS.windows }, (_, ordinal) => ({
    id: `window-${ordinal}`,
    name: `window-${ordinal}`,
    root: treeWithPanes(1, `pane-${ordinal}`),
  }));
  expect(readWorkspace({ ...base, windows }).ok).toBe(true);
  expect(
    readWorkspace({
      ...base,
      windows: [...windows, { id: "extra-window", name: "extra", root: treeWithPanes(1, "extra-pane") }],
    }).ok,
  ).toBe(false);
  const atPaneLimit = {
    ...base,
    windows: [{ id: "window", name: "main", root: treeWithPanes(WORKSPACE_LIMITS.panes) }],
  };
  expect(readWorkspace(atPaneLimit).ok).toBe(true);
  expect(
    readWorkspace({
      ...base,
      windows: [{ id: "window", name: "main", root: treeWithPanes(WORKSPACE_LIMITS.panes + 1) }],
    }).ok,
  ).toBe(false);
  const layouts = Array.from({ length: WORKSPACE_LIMITS.layouts }, (_, ordinal) => ({
    name: `layout-${ordinal}`,
    windows: base.windows,
  }));
  expect(readWorkspace({ ...base, layouts }).ok).toBe(true);
  expect(readWorkspace({ ...base, layouts: [...layouts, { name: "extra", windows: base.windows }] }).ok).toBe(
    false,
  );
});
test("revision, ratios, control characters and unknown edit kinds are refused at the wire boundary", () => {
  expect(parseWorkspaceCreate({ name: "new", seat: "shell" })).toMatchObject({
    ok: true,
    value: { windowName: "main" },
  });
  for (const edit of [
    { kind: "resizePane", splitId: "split", ratio: 0.01 },
    { kind: "resizePane", splitId: "split", ratio: 1 },
    { kind: "renameWorkspace", name: "\u0007" },
    { kind: "selectPane", paneId: "original" },
  ]) {
    expect(parseWorkspaceEdit({ workspaceId: "workspace", expectedRevision: 1, edit }).ok).toBe(false);
  }
  expect(
    parseWorkspaceEdit({
      workspaceId: "workspace",
      expectedRevision: 0,
      edit: { kind: "closePane", paneId: "original" },
    }).ok,
  ).toBe(false);
});
test("integer panes fill available cells, respect subtree minima and translate mouse coordinates", () => {
  const nested = accepted(
    editWorkspace(split(), {
      edit: { kind: "splitPane", paneId: "added", seat: "log", axis: "vertical", ratio: 0.9 },
      ids: { paneId: "third", splitId: "nested", windowId: "unused" },
    }),
  );
  const viewport = { cols: 81, rows: 10 };
  const geometry = workspaceGeometry(rootOf(nested), viewport);
  expect(geometry.panes).toMatchObject([
    { paneId: "original", x: 0, y: 0, cols: 40, rows: 10 },
    { paneId: "added", x: 41, y: 0, cols: 40, rows: 5 },
    { paneId: "third", x: 41, y: 6, cols: 40, rows: 4 },
  ]);
  expect(
    geometry.panes.reduce((area, pane) => area + pane.cols * pane.rows, 0) +
      geometry.dividers.reduce((area, divider) => area + divider.cols * divider.rows, 0),
  ).toBe(viewport.cols * viewport.rows);
  expect(workspacePointer(geometry, { x: 41, y: 6 })).toEqual({
    paneId: "third",
    seat: "log",
    col: 1,
    row: 1,
  });
});
test("separators receive no input and compact viewers keep geometry separate", () => {
  const root = rootOf(split());
  const wide = workspaceGeometry(root, { cols: 81, rows: 24 });
  expect(wide.isCompact).toBe(false);
  expect(wide.panes).toMatchObject([
    { x: 0, cols: 40 },
    { x: 41, cols: 40 },
  ]);
  expect(workspacePointer(wide, { x: 40, y: 3 })).toBeUndefined();
  expect(workspacePointer(wide, { x: 43, y: 3 })).toEqual({
    paneId: "added",
    seat: "editor",
    col: 3,
    row: 4,
  });
  expect(workspaceGeometry(root, { cols: 20, rows: 4 })).toEqual({
    isCompact: true,
    panes: [],
    dividers: [],
  });
  expect(workspaceGeometry(root, { cols: Number.NaN, rows: 4 }).isCompact).toBe(true);
  expect(root).toEqual(rootOf(split()));
});
