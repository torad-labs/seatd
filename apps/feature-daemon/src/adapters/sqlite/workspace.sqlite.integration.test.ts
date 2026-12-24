import { expect, test } from "bun:test";
import { WORKSPACE_LIMITS, type Workspace } from "@seatd/protocol/workspace.types";
import { openSeatdDatabase } from "./seatd-database.ts";
import { createWorkspaceRepositorySqlite } from "./workspace.sqlite.ts";

function workspaceNumber(index: number, revision: number): Workspace {
  return {
    id: `workspace-${index}`,
    name: `work ${index}`,
    revision,
    windows: [
      { id: `window-${index}`, name: "main", root: { kind: "pane", id: `pane-${index}`, seat: "shell" } },
    ],
    layouts: [],
  };
}

test("a full store allows an edit but not a new workspace until a slot is freed", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  const workspaces = createWorkspaceRepositorySqlite(seatd.database);
  for (let index = 0; index < WORKSPACE_LIMITS.workspaces; index += 1) {
    const stored = workspaces.put({ workspace: workspaceNumber(index, 1), expectedRevision: null });
    if (stored !== "saved") {
      throw new Error(`workspace ${index} was not stored: ${stored}`);
    }
  }

  const extra = workspaceNumber(WORKSPACE_LIMITS.workspaces, 1);
  expect(workspaces.put({ workspace: extra, expectedRevision: null })).toBe("limit");
  expect(workspaces.get(extra.id)).toBeUndefined();
  expect(workspaces.list()).toHaveLength(WORKSPACE_LIMITS.workspaces);
  const changed = workspaceNumber(0, 2);
  expect(workspaces.put({ workspace: changed, expectedRevision: 1 })).toBe("saved");
  expect(workspaces.get(changed.id)?.revision).toBe(2);
  expect(workspaces.remove({ id: changed.id, expectedRevision: 2 })).toBe(true);
  expect(workspaces.put({ workspace: extra, expectedRevision: null })).toBe("saved");
  expect(workspaces.get(extra.id)).toEqual(extra);
});
