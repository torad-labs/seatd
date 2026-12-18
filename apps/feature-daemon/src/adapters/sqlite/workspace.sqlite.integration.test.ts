import { afterAll, describe, expect, test } from "bun:test";
import { WORKSPACE_LIMITS, type Workspace } from "@seatd/protocol/workspace.types";
import type { WorkspaceRepository } from "#features/workspaces/workspace.repository.ts";
import { openSeatdDatabase } from "./seatd-database.ts";
import { createWorkspaceRepositorySqlite } from "./workspace.sqlite.ts";

/*
 * The workspaces `seatd.db` keeps: how many it holds, and what a write to one of them is refused for. Each test opens
 * its own database, and they all stay open until the file's tests are done.
 */

const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function repository(): WorkspaceRepository {
  return createWorkspaceRepositorySqlite(openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database);
}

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

/** A repository already holding as many workspaces as the daemon keeps. */
function fullRepository(): WorkspaceRepository {
  const workspaces = repository();
  for (let index = 0; index < WORKSPACE_LIMITS.workspaces; index += 1) {
    const stored = workspaces.put({ workspace: workspaceNumber(index, 1), expectedRevision: null });
    if (stored !== "saved") {
      throw new Error(`workspace ${index} was not stored: ${stored}`);
    }
  }
  return workspaces;
}

describe("the workspaces seatd.db keeps", () => {
  test("a new workspace is refused once the daemon keeps as many as it may, and none is stored", () => {
    const workspaces = fullRepository();
    const extra = workspaceNumber(WORKSPACE_LIMITS.workspaces, 1);
    expect(workspaces.put({ workspace: extra, expectedRevision: null })).toBe("limit");
    expect(workspaces.get(extra.id)).toBeUndefined();
    expect(workspaces.list()).toHaveLength(WORKSPACE_LIMITS.workspaces);
  });

  test("a workspace already kept can still be saved anew when the daemon keeps as many as it may", () => {
    const workspaces = fullRepository();
    const changed = workspaceNumber(0, 2);
    expect(workspaces.put({ workspace: changed, expectedRevision: 1 })).toBe("saved");
    expect(workspaces.get(changed.id)?.revision).toBe(2);
  });

  test("a workspace removed makes room for a new one", () => {
    const workspaces = fullRepository();
    expect(workspaces.remove({ id: workspaceNumber(0, 1).id, expectedRevision: 1 })).toBe(true);
    const extra = workspaceNumber(WORKSPACE_LIMITS.workspaces, 1);
    expect(workspaces.put({ workspace: extra, expectedRevision: null })).toBe("saved");
  });
});
