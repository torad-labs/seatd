import type { PlacedSeat, RosterLevel } from "../roster/roster-groups.policy.ts";
import type { TopKey } from "./top-keys.policy.ts";

/*
 * What a person has chosen in `seatd top`, and what each key does to it: the grouping, the seat selected, the filter,
 * and what is open over the seats. A key that asks for more than the view can do itself, quitting, attaching or
 * reading a seat's status, says so as the action the run carries out. No key here reaches a seat.
 */

/** The groupings `g` goes through, in order: as `list --by` names them, none last. */
const GROUPINGS: readonly (readonly RosterLevel[])[] = [["repo", "work"], ["repo"], ["work"], ["group"], []];

type TopMode =
  /** The seats, and the keys that move among them. */
  | { readonly kind: "view" }
  /** The filter is being typed: every printable key is part of it. */
  | { readonly kind: "filtering" }
  /** The status panel of one seat is open. */
  | { readonly kind: "status"; readonly seat: string }
  /** The list of keys is open. */
  | { readonly kind: "keys" };

interface TopState {
  readonly levels: readonly RosterLevel[];
  /** The seat the selection is on, which stays on it however the list moves under it. */
  readonly selected: string | undefined;
  /** What a seat's name, repository or work must hold to be shown; empty shows every seat. */
  readonly filter: string;
  readonly mode: TopMode;
}

type TopAction =
  | { readonly kind: "none" | "draw" | "quit" }
  | { readonly kind: "attach" | "status"; readonly seat: string };

interface Stepped {
  readonly state: TopState;
  readonly action: TopAction;
}

const DRAW: TopAction = { kind: "draw" };
const QUIT: TopAction = { kind: "quit" };
const NONE: TopAction = { kind: "none" };
const VIEW: TopMode = { kind: "view" };

function initialState(levels: readonly RosterLevel[]): TopState {
  return { levels, selected: undefined, filter: "", mode: VIEW };
}

/** Whether the seat's name, repository or work holds the filter, whatever their case. */
function isShown(seat: PlacedSeat, filter: string): boolean {
  const wanted = filter.toLowerCase();
  return [seat.row.seat, seat.repo, seat.work].some((text) => text.toLowerCase().includes(wanted));
}

/** The seat the selection is on among those shown: the one chosen while it is shown, else the first. */
function selectedIn(state: TopState, shown: readonly string[]): string | undefined {
  if (state.selected !== undefined && shown.includes(state.selected)) {
    return state.selected;
  }
  return shown[0];
}

function moved(state: TopState, input: { readonly shown: readonly string[]; readonly by: number }): Stepped {
  const { shown } = input;
  const at = shown.indexOf(selectedIn(state, shown) ?? "");
  const next = shown[Math.max(0, Math.min(shown.length - 1, at + input.by))];
  return { state: { ...state, selected: next }, action: DRAW };
}

/** The grouping after the one in use, back to the first after none, or the first where the one in use is not among them. */
function nextLevels(levels: readonly RosterLevel[]): readonly RosterLevel[] {
  const at = GROUPINGS.findIndex((grouping) => grouping.join(",") === levels.join(","));
  return GROUPINGS[(at + 1) % GROUPINGS.length] ?? [];
}

function typed(state: TopState, key: TopKey): Stepped {
  switch (key.kind) {
    case "char":
      return { state: { ...state, filter: state.filter + key.char }, action: DRAW };
    case "backspace":
      return { state: { ...state, filter: state.filter.slice(0, -1) }, action: DRAW };
    case "enter":
      return { state: { ...state, mode: VIEW }, action: DRAW };
    case "escape":
      return { state: { ...state, filter: "", mode: VIEW }, action: DRAW };
    default:
      return { state, action: NONE };
  }
}

/** A panel closes on Escape, and on the key that opened it. */
function overPanel(state: TopState, key: TopKey): Stepped {
  let opener = "s";
  if (state.mode.kind === "keys") {
    opener = "?";
  }
  if (key.kind === "escape" || (key.kind === "char" && key.char === opener)) {
    return { state: { ...state, mode: VIEW }, action: DRAW };
  }
  if (key.kind === "char" && key.char === "q") {
    return { state, action: QUIT };
  }
  return { state, action: NONE };
}

function onSelection(
  state: TopState,
  input: { readonly shown: readonly string[]; readonly kind: "attach" | "status" },
): Stepped {
  const seat = selectedIn(state, input.shown);
  if (seat === undefined) {
    return { state, action: NONE };
  }
  if (input.kind === "status") {
    return {
      state: { ...state, selected: seat, mode: { kind: "status", seat } },
      action: { kind: "status", seat },
    };
  }
  return { state: { ...state, selected: seat }, action: { kind: "attach", seat } };
}

/** What a character does over the seats. */
function charInView(
  state: TopState,
  input: { readonly shown: readonly string[]; readonly char: string },
): Stepped {
  const { shown } = input;
  switch (input.char) {
    case "q":
      return { state, action: QUIT };
    case "j":
      return moved(state, { shown, by: 1 });
    case "k":
      return moved(state, { shown, by: -1 });
    case "s":
      return onSelection(state, { shown, kind: "status" });
    case "/":
      return { state: { ...state, mode: { kind: "filtering" } }, action: DRAW };
    case "?":
      return { state: { ...state, mode: { kind: "keys" } }, action: DRAW };
    case "g":
      return { state: { ...state, levels: nextLevels(state.levels) }, action: DRAW };
    default:
      return { state, action: NONE };
  }
}

function inView(
  state: TopState,
  input: { readonly shown: readonly string[]; readonly key: TopKey },
): Stepped {
  const { shown, key } = input;
  switch (key.kind) {
    case "char":
      return charInView(state, { shown, char: key.char });
    case "up":
      return moved(state, { shown, by: -1 });
    case "down":
      return moved(state, { shown, by: 1 });
    case "enter":
      return onSelection(state, { shown, kind: "attach" });
    case "escape":
      return { state: { ...state, filter: "" }, action: DRAW };
    default:
      return { state, action: NONE };
  }
}

/** The state after `key`, with `shown` the seats shown in the order they are drawn, and what the run must do. */
function pressed(
  state: TopState,
  input: { readonly key: TopKey; readonly shown: readonly string[] },
): Stepped {
  const { key } = input;
  if (key.kind === "interrupt") {
    return { state, action: QUIT };
  }
  switch (state.mode.kind) {
    case "filtering":
      return typed(state, key);
    case "status":
    case "keys":
      return overPanel(state, key);
    default:
      return inView(state, input);
  }
}

export type { TopAction, TopMode, TopState };
export { initialState, isShown, pressed, selectedIn };
