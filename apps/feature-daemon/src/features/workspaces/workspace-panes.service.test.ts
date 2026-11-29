import { describe, expect, test } from "bun:test";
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

describe("a workspace's panes after a seat's rename", () => {
  test("every pane that showed the seat shows its new name, in its windows and its layouts, at the next revision", () => {
    const renamed = workspaceWithSeatRenamed(WORKSPACE, { from: "eli-1", to: "seatd-dev-composer" });
    expect(renamed?.revision).toBe(REVISION + 1);
    expect(JSON.stringify(renamed)).not.toContain('"eli-1"');
    expect(JSON.stringify(renamed?.windows)).toContain('"eli-2"');
    expect(renamed?.layouts[0]?.windows[0]?.root).toEqual({
      kind: "pane",
      id: "p3",
      seat: "seatd-dev-composer",
    });
  });

  test("a workspace that never showed the seat is left as it is", () => {
    expect(workspaceWithSeatRenamed(WORKSPACE, { from: "ghost", to: "other" })).toBeUndefined();
  });
});
