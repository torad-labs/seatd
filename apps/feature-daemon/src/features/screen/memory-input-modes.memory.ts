const CSI = "\u001b[";
const CURSOR_KEYS = 1;
const X10_MOUSE = 9;
const CLICK_MOUSE = 1000;
const DRAG_MOUSE = 1002;
const MOTION_MOUSE = 1003;
const FOCUS = 1004;
const UTF8_MOUSE = 1005;
const SGR_MOUSE = 1006;
const URXVT_MOUSE = 1015;
const ALTERNATE_SCROLL = 1007;
const BRACKETED_PASTE = 2004;
const PRIVATE_MODES: readonly number[] = [
  CURSOR_KEYS,
  X10_MOUSE,
  CLICK_MOUSE,
  DRAG_MOUSE,
  MOTION_MOUSE,
  FOCUS,
  UTF8_MOUSE,
  SGR_MOUSE,
  URXVT_MOUSE,
  ALTERNATE_SCROLL,
  BRACKETED_PASTE,
];
const MOUSE_PROTOCOLS: readonly number[] = [X10_MOUSE, CLICK_MOUSE, DRAG_MOUSE, MOTION_MOUSE];
const MOUSE_ENCODINGS: readonly number[] = [UTF8_MOUSE, SGR_MOUSE, URXVT_MOUSE];

export interface MemoryInputModes {
  readonly privateModes: Set<number>;
  isApplicationKeypad: boolean;
  isNewLine: boolean;
}

/** Alternate scroll starts off, as in seatd's rio-vt: it is on only once the program asks for it. */
export function createInputModes(): MemoryInputModes {
  return { privateModes: new Set(), isApplicationKeypad: false, isNewLine: false };
}

/** Mouse protocols and encodings, urxvt's among them, each have one active choice, as in seatd's rio-vt. */
export function applyInputMode(
  state: MemoryInputModes,
  input: { readonly mode: number; readonly isSet: boolean },
): void {
  const { mode, isSet } = input;
  if (!PRIVATE_MODES.includes(mode)) {
    return;
  }
  if (MOUSE_PROTOCOLS.includes(mode)) {
    for (const other of MOUSE_PROTOCOLS) {
      state.privateModes.delete(other);
    }
  }
  if (isSet && MOUSE_ENCODINGS.includes(mode)) {
    for (const other of MOUSE_ENCODINGS) {
      state.privateModes.delete(other);
    }
  }
  if (isSet) {
    state.privateModes.add(mode);
  } else {
    state.privateModes.delete(mode);
  }
}

/** Explicit reset and current setters; no queries or screen mutations. */
export function renderInputModes(state: MemoryInputModes): string {
  let bytes = "\u0018";
  for (const mode of PRIVATE_MODES) {
    bytes += `${CSI}?${mode}l`;
  }
  for (const mode of PRIVATE_MODES) {
    if (state.privateModes.has(mode)) {
      bytes += `${CSI}?${mode}h`;
    }
  }
  if (state.isApplicationKeypad) {
    bytes += "\u001b=";
  } else {
    bytes += "\u001b>";
  }
  if (state.isNewLine) {
    return `${bytes}${CSI}20h`;
  }
  return `${bytes}${CSI}20l`;
}
