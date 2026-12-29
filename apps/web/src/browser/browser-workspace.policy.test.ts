import { expect, test } from "bun:test";
import type { WorkspaceNode, WorkspacePane } from "@seatd/protocol/workspace.types";
import { workspacePaneViews } from "./browser-workspace.policy.ts";

function pane(id: string): WorkspacePane {
  return { kind: "pane", id, seat: id };
}

function split(first: WorkspaceNode, second: WorkspaceNode): WorkspaceNode {
  return { kind: "split", id: "split", axis: "horizontal", ratio: 0.5, first, second };
}

test("a pane split off later takes its place in the window, and panes of other windows stay out", () => {
  const views = new Map([
    ["a", "first"],
    ["b", "second"],
    ["elsewhere", "other window"],
    ["c", "split off a"],
  ]);
  const root = split(split(pane("a"), pane("c")), pane("b"));
  expect([...workspacePaneViews(root, views)]).toEqual([
    ["a", "first"],
    ["c", "split off a"],
    ["b", "second"],
  ]);
});
