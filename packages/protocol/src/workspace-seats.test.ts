import { expect, test } from "bun:test";
import type { WorkspaceWindow } from "./workspace.types.ts";
import { workspaceSeats } from "./workspace-reader.ts";

/** The seats a workspace shows are the seats its panes name, on both sides of every split, in every window. */

const windows: readonly WorkspaceWindow[] = [
  {
    id: "main",
    name: "main",
    root: {
      kind: "split",
      id: "outer",
      axis: "horizontal",
      ratio: 0.5,
      first: { kind: "pane", id: "p1", seat: "builder" },
      second: {
        kind: "split",
        id: "inner",
        axis: "vertical",
        ratio: 0.5,
        first: { kind: "pane", id: "p2", seat: "reviewer" },
        second: { kind: "pane", id: "p3", seat: "tester" },
      },
    },
  },
  { id: "logs", name: "logs", root: { kind: "pane", id: "p4", seat: "builder" } },
];

test("a workspace shows every seat its panes name, each once, whichever side of a split the pane is on", () => {
  expect([...workspaceSeats(windows)].sort()).toEqual(["builder", "reviewer", "tester"]);
});

test("a workspace with no window shows no seat", () => {
  expect(workspaceSeats([])).toEqual([]);
});
