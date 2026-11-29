import { describe, expect, test } from "bun:test";
import { keysOf } from "./top-keys.policy.ts";
import { initialState, pressed, type TopAction, type TopState } from "./top-state.policy.ts";

/*
 * What `seatd top` makes of the bytes a person types: the keys read from them, and what those keys do to the view's
 * state, through the same reader and key machine the run uses.
 */

const SHOWN = ["ant", "bee", "cat"] as const;
const ESC = "\u001b";
/** What a terminal sends for each key, the arrows in both their forms, and two sequences that are no key here. */
const SENT = {
  up: `${ESC}[A`,
  upSs3: `${ESC}OA`,
  down: `${ESC}[B`,
  downSs3: `${ESC}OB`,
  crlf: "\r\n",
  enter: "\r",
  backspace: "\u007f",
  interrupt: "\u0003",
  functionFive: `${ESC}[15~`,
  mouse: `${ESC}[<0;10;5M`,
} as const;

interface Typed {
  readonly state: TopState;
  readonly actions: readonly TopAction["kind"][];
}

/** The state after typing `text` from `from`, and the action each key asked for. */
function typing(text: string, from: TopState = initialState(["repo", "work"])): Typed {
  let state = from;
  const actions: TopAction["kind"][] = [];
  for (const key of keysOf(text)) {
    const { state: next, action } = pressed(state, { key, shown: SHOWN });
    state = next;
    actions.push(action.kind);
  }
  return { state, actions };
}

describe("the keys read from what is typed", () => {
  test("characters, both forms of each arrow, Enter, Backspace and Ctrl-C each read as one key", () => {
    expect(
      keysOf(
        [
          "j",
          SENT.up,
          SENT.upSs3,
          SENT.down,
          SENT.downSs3,
          SENT.crlf,
          SENT.enter,
          SENT.backspace,
          SENT.interrupt,
        ].join(""),
      ).map((key) => key.kind),
    ).toEqual(["char", "up", "up", "down", "down", "enter", "enter", "backspace", "interrupt"]);
  });

  test("a function key or a mouse report is skipped whole, and Escape alone is Escape", () => {
    expect(keysOf(`${SENT.functionFive}${SENT.mouse}q${ESC}`)).toEqual([
      { kind: "char", char: "q" },
      { kind: "escape" },
    ]);
  });
});

describe("what the keys do to the view", () => {
  test("j and k move the selection and stop at either end of the seats shown", () => {
    expect(typing("jjjj").state.selected).toBe("cat");
    expect(typing("jjjjkkkk").state.selected).toBe("ant");
  });

  test("g goes through repo and work, repo, work, group and none, then back to the first", () => {
    const levels = ["g", "gg", "ggg", "gggg", "ggggg"].map((keys) => typing(keys).state.levels.join(","));
    expect(levels).toEqual(["repo", "work", "group", "", "repo,work"]);
  });

  test("while the filter is typed, q is part of it and Ctrl-C still quits; Escape clears it", () => {
    const filtering = typing("/qa");
    expect(filtering.state.filter).toBe("qa");
    expect(filtering.actions).not.toContain("quit");
    expect(typing("\u001b", filtering.state).state.filter).toBe("");
    expect(typing("\u0003", filtering.state).actions).toEqual(["quit"]);
  });

  test("Enter attaches to the seat selected, and s opens its status until s or Escape closes it", () => {
    expect(typing("j\r").actions.at(-1)).toBe("attach");
    const opened = typing("jjs");
    expect(opened.state.mode).toEqual({ kind: "status", seat: "cat" });
    expect(typing("s", opened.state).state.mode.kind).toBe("view");
    expect(typing("\u001b", opened.state).state.mode.kind).toBe("view");
  });

  test("a key that means nothing changes nothing, and over the keys only Escape, ? and q do", () => {
    expect(new Set(typing(`abcxyz${SENT.functionFive}`).actions)).toEqual(new Set(["none"]));
    const over = typing("?");
    expect(typing("/sj\r", over.state)).toEqual({
      state: over.state,
      actions: ["none", "none", "none", "none"],
    });
    expect(typing("?", over.state).state.mode.kind).toBe("view");
  });
});
