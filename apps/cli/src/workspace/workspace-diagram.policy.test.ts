import { describe, expect, test } from "bun:test";
import type { WorkspaceWindow } from "@seatd/protocol/workspace.types";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { windowDiagram } from "./workspace-diagram.policy.ts";

const PLAIN: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const WIDTH = 30;
const NESTED_WIDTH = 60;
/** Narrower than the three panes need side by side: each needs ten cells and a border. */
const NARROW_WIDTH = 20;
/** How many wide characters the wide seat's name holds: more than its box has cells for. */
const WIDE_RUN = 20;
const WIDE_SEAT = "界".repeat(WIDE_RUN);
/** The cells a box's borders and padding take from its width: a border and a space on each side. */
const BOX_EDGES = 4;
/** How many of the wide seat's characters fit in a 30-wide box with its padding: 26 cells. */
const WIDE_KEPT = 13;

/** A window with `a` beside a stack of `b` over `c`, the left side 0.5 of the width. */
const window: WorkspaceWindow = {
  id: "w",
  name: "code",
  root: {
    kind: "split",
    id: "split-ab",
    axis: "horizontal",
    ratio: 0.5,
    first: { kind: "pane", id: "pane-a00", seat: "a" },
    second: {
      kind: "split",
      id: "split-bc",
      axis: "vertical",
      ratio: 0.5,
      first: { kind: "pane", id: "pane-b00", seat: "b" },
      second: { kind: "pane", id: "pane-c00", seat: "c" },
    },
  },
};
const activities = new Map([
  ["a", "working"],
  ["b", "idle"],
]);

function drawn(look: Look): string[] {
  return windowDiagram({ window, activities, width: WIDTH, look }).map(plainText);
}

describe("a window's diagram", () => {
  test("draws the panes as boxes that share their borders, each split's id on its divider", () => {
    expect(drawn(PLAIN)).toEqual([
      "┌──────────────┬ split-ab ───┐",
      "│ pane-a00     │ pane-b00    │",
      "│ a            │ b           │",
      "│ working      │ idle        │",
      "│              ├─ split-bc ──┤",
      "│              │ pane-c00    │",
      "│              │ c           │",
      "│              │ no seat     │",
      "└──────────────┴─────────────┘",
    ]);
  });

  test("is as wide as it is asked to be, in ASCII when the look is", () => {
    const lines = drawn({ ...PLAIN, isAscii: true });
    expect(lines[0]).toBe("+--------------+ split-ab ---+");
    expect(lines.every((line) => Bun.stringWidth(line) === WIDTH)).toBe(true);
  });
});

describe("a window's diagram at any width", () => {
  test("gives a nested split the room its panes need, whatever ratio the outer split asks for", () => {
    const nested: WorkspaceWindow = {
      id: "w",
      name: "code",
      root: {
        kind: "split",
        id: "outer000",
        axis: "horizontal",
        ratio: 0.1,
        first: {
          kind: "split",
          id: "inner000",
          axis: "horizontal",
          ratio: 0.5,
          first: { kind: "pane", id: "pane-alpha", seat: "alpha" },
          second: { kind: "pane", id: "pane-beta", seat: "beta" },
        },
        second: { kind: "pane", id: "pane-gamma", seat: "gamma" },
      },
    };
    const lines = windowDiagram({ window: nested, activities, width: NESTED_WIDTH, look: PLAIN }).map(
      plainText,
    );
    expect(lines[0]).toBe("┌──────────┬ inner000 ┬ outer000 ──────────────────────────┐");
    expect(lines[2]).toBe("│ alpha    │ beta     │ gamma                              │");
    expect(lines.every((line) => Bun.stringWidth(line) === NESTED_WIDTH)).toBe(true);
  });

  test("cuts a wide seat name in cells, so its row stays as wide as the diagram", () => {
    const wide: WorkspaceWindow = {
      id: "w",
      name: "code",
      root: { kind: "pane", id: "pane-wide", seat: WIDE_SEAT },
    };
    const lines = windowDiagram({ window: wide, activities, width: WIDTH, look: PLAIN }).map(plainText);
    expect(lines[2]).toBe(`│ ${"界".repeat(WIDE_KEPT)} │`);
    expect(lines.every((line) => Bun.stringWidth(line) === WIDTH)).toBe(true);
  });

  test("draws each pane at the full width, one under another, where the width cannot hold the splits", () => {
    const lines = windowDiagram({ window, activities, width: NARROW_WIDTH, look: PLAIN }).map(plainText);
    expect(lines[0]).toBe("too narrow for its splits: each pane in turn".slice(0, NARROW_WIDTH));
    expect(lines.slice(1).filter((line) => line.startsWith("├"))).toHaveLength(2);
    expect(lines.slice(1).every((line) => Bun.stringWidth(line) === NARROW_WIDTH)).toBe(true);
    for (const seat of ["a", "b", "c"]) {
      expect(lines).toContain(`│ ${seat.padEnd(NARROW_WIDTH - BOX_EDGES)} │`);
    }
  });
});
