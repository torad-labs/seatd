import { expect, test } from "bun:test";
import type { Workspace } from "@seatd/protocol/workspace.types";
import { workspaceWithSeatRenamed } from "./workspace-panes.service.ts";

/** A renamed seat's workspace panes follow it (33-session-names.md section 5). */

const REVISION = 3;

const WORKSPACE: Workspace = {
  id: "w1",
  name: "fleet",
  revision: REVISION,
  windows: [
    {
      id: "win1",
      name: "main",
      root: {
        kind: "split",
        id: "s1",
        axis: "horizontal",
        ratio: 0.5,
        first: { kind: "pane", id: "p1", seat: "eli-1" },
        second: { kind: "pane", id: "p2", seat: "eli-2" },
      },
    },
  ],
  layouts: [
    {
      name: "solo",
      windows: [{ id: "win2", name: "solo", root: { kind: "pane", id: "p3", seat: "eli-1" } }],
    },
  ],
};

test("renaming is idempotent across live and saved panes and leaves the input untouched", () => {
  const before = structuredClone(WORKSPACE);
  const rename = { from: ["eli-1"], to: "seatd-dev-composer" };
  const updated = workspaceWithSeatRenamed(WORKSPACE, rename);
  if (updated === undefined) {
    throw new Error("a referenced seat was not renamed");
  }
  expect(updated.revision).toBe(REVISION + 1);
  expect(updated.windows[0]?.root).toMatchObject({
    kind: "split",
    first: { kind: "pane", id: "p1", seat: rename.to },
    second: { kind: "pane", id: "p2", seat: "eli-2" },
  });
  expect(updated.layouts[0]?.windows[0]?.root).toEqual({ kind: "pane", id: "p3", seat: rename.to });
  expect(workspaceWithSeatRenamed(updated, rename)).toBeUndefined();
  expect(WORKSPACE).toEqual(before);
});

test("a pane still under its seat's launch name follows a later rename, and a rename back moves none", () => {
  const renamed = workspaceWithSeatRenamed(WORKSPACE, { from: ["eli-1", "composer"], to: "composer-fix" });
  expect(renamed?.layouts[0]?.windows[0]?.root).toEqual({ kind: "pane", id: "p3", seat: "composer-fix" });
  expect(workspaceWithSeatRenamed(WORKSPACE, { from: ["eli-1", "composer"], to: "eli-1" })).toBeUndefined();
});
