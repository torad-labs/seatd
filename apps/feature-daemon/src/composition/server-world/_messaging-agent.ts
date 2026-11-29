/*
 * The program in one seat's terminal, as the messaging world runs it: it answers the closed loop the way a
 * coding agent's TUI does, and draws as `_agent-screen.ts` says. It reads its terminal as one byte stream, wherever
 * the writes that made it begin and end: Ctrl-A moves to the start of its input line and Ctrl-K kills to its end,
 * a bracketed paste is drawn at the cursor once its closing delimiter arrives, and Enter takes the line as a turn.
 * The faults a test asks for are this program's.
 */

import { agentFrame } from "./_agent-screen.ts";

const LINE_START = "\u0001";
const KILL_TO_END = "\u000b";
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ENTER = "\r";

/** What a step of reading consumed: it called for a redraw, or it did not. */
type ConsumedStep = "consumed" | "redraw";
/** What one step of reading did: nothing more can be read yet, or it consumed something. */
type ReadStep = "stalled" | ConsumedStep;

interface HeldEcho {
  text: string | undefined;
}

/** What the program holds between the bytes it reads. */
interface AgentState {
  readonly host: AgentHost;
  onPaste(text: string): void;
  /** The terminal's bytes, decoded as a stream, so a character a write split in two is read whole. */
  readonly stream: TextDecoder;
  readonly turnListeners: ((text: string) => void)[];
  /** What arrived and is not consumed yet: the start of a paste delimiter, or a paste not closed yet. */
  unread: string;
  isInPaste: boolean;
  input: string;
  cursor: number;
  isKillIgnored: boolean;
  isHidingPastes: boolean;
  heldEcho: HeldEcho | undefined;
  enterToIgnore: number;
  isModalShown: boolean;
  isStarting: boolean;
  pieceSize: number;
  nextPaste: (() => void) | undefined;
}

function createState(options: AgentProgramOptions): AgentState {
  return {
    host: options.host,
    onPaste: options.onPaste,
    stream: new TextDecoder(),
    turnListeners: [],
    unread: "",
    isInPaste: false,
    input: "",
    cursor: 0,
    isKillIgnored: false,
    isHidingPastes: false,
    heldEcho: undefined,
    enterToIgnore: 0,
    isModalShown: false,
    isStarting: false,
    pieceSize: Number.POSITIVE_INFINITY,
    nextPaste: undefined,
  };
}

/** Draws the program's whole screen as it is now. */
function draw(state: AgentState): void {
  state.host.emit(agentFrame(state));
}

function insert(state: AgentState, text: string): void {
  state.input = `${state.input.slice(0, state.cursor)}${text}${state.input.slice(state.cursor)}`;
  state.cursor += text.length;
}

/** Answers a closed paste; true when the program draws it now. */
function answerPaste(state: AgentState, text: string): boolean {
  state.onPaste(text);
  const run = state.nextPaste;
  state.nextPaste = undefined;
  run?.();
  if (state.isHidingPastes) {
    return false;
  }
  if (state.heldEcho !== undefined) {
    state.heldEcho.text = text;
    return false;
  }
  insert(state, text);
  return true;
}

/** Answers Enter: the turn it takes draws the empty line itself. */
function answerEnter(state: AgentState): void {
  if (state.enterToIgnore > 0) {
    state.enterToIgnore -= 1;
    return;
  }
  const turn = state.input;
  state.input = "";
  state.cursor = 0;
  draw(state);
  for (const listener of state.turnListeners) {
    listener(turn);
  }
}

/** Answers Ctrl-K: the line is cut at the cursor, unless the program was told to leave it. */
function answerKill(state: AgentState): boolean {
  if (!state.isKillIgnored) {
    state.input = state.input.slice(0, state.cursor);
  }
  return true;
}

/** Answers one key; true when the program redraws for it. */
function answerKey(state: AgentState, key: string): boolean {
  if (key === LINE_START) {
    state.cursor = 0;
    return true;
  }
  if (key === KILL_TO_END) {
    return answerKill(state);
  }
  if (key === ENTER) {
    answerEnter(state);
    return false;
  }
  insert(state, key);
  return true;
}

function stepOf(isRedrawn: boolean): ConsumedStep {
  if (isRedrawn) {
    return "redraw";
  }
  return "consumed";
}

/** Consumes a paste once its closing delimiter has arrived. */
function consumePaste(state: AgentState): ReadStep {
  const close = state.unread.indexOf(PASTE_END);
  if (close === -1) {
    return "stalled";
  }
  const text = state.unread.slice(0, close);
  state.unread = state.unread.slice(close + PASTE_END.length);
  state.isInPaste = false;
  return stepOf(answerPaste(state, text));
}

/** Consumes the next piece of what has arrived: a paste, a paste delimiter, or one key. */
function consumeNext(state: AgentState): ReadStep {
  if (state.isInPaste) {
    return consumePaste(state);
  }
  if (state.unread.length === 0) {
    return "stalled";
  }
  if (state.unread.startsWith(PASTE_START)) {
    state.unread = state.unread.slice(PASTE_START.length);
    state.isInPaste = true;
    return "consumed";
  }
  if (PASTE_START.startsWith(state.unread)) {
    // The start of a paste delimiter, or of nothing yet: the rest decides.
    return "stalled";
  }
  const key = state.unread.slice(0, 1);
  state.unread = state.unread.slice(1);
  return stepOf(answerKey(state, key));
}

/** Consumes all it can of what has arrived, and redraws once if anything it consumed calls for it. */
function read(state: AgentState, bytes: Uint8Array): void {
  state.unread += state.stream.decode(bytes, { stream: true });
  let isDirty = false;
  for (let step = consumeNext(state); step !== "stalled"; step = consumeNext(state)) {
    isDirty = isDirty || step === "redraw";
  }
  if (isDirty) {
    draw(state);
  }
}

/** Reads a write in pieces of the size the program was told to, the whole write by default. */
function readWrite(state: AgentState, bytes: Uint8Array): void {
  for (let at = 0; at < bytes.length; at += state.pieceSize) {
    read(state, bytes.subarray(at, Math.min(bytes.length, at + state.pieceSize)));
  }
}

function holdEcho(state: AgentState): () => void {
  const hold: HeldEcho = { text: undefined };
  state.heldEcho = hold;
  return (): void => {
    state.heldEcho = undefined;
    if (hold.text !== undefined) {
      insert(state, hold.text);
      draw(state);
    }
  };
}

function controlsOf(state: AgentState): AgentControls {
  return {
    keepInput: (text: string): void => {
      state.isKillIgnored = true;
      state.input = text;
      state.cursor = text.length;
      draw(state);
    },
    hidePastes: (): void => {
      state.isHidingPastes = true;
    },
    holdEcho: (): (() => void) => holdEcho(state),
    ignoreEnter: (count: number = Number.POSITIVE_INFINITY): void => {
      state.enterToIgnore = count;
    },
    showModal: (): void => {
      state.isModalShown = true;
      draw(state);
    },
    clearModal: (): void => {
      state.isModalShown = false;
      draw(state);
    },
    startUp: (): void => {
      state.isStarting = true;
      draw(state);
    },
    finishStarting: (): void => {
      state.isStarting = false;
      draw(state);
    },
    onTurn: (listener: (text: string) => void): void => {
      state.turnListeners.push(listener);
    },
    onNextPaste: (run: () => void): void => {
      state.nextPaste = run;
    },
    readInPieces: (size: number): void => {
      state.pieceSize = size;
    },
  };
}

/** The ways a test makes the program fail to answer the closed loop. */
export interface AgentControls {
  /** Shows `leftover` on the input line and leaves Ctrl-K unanswered, so the loop never sees the line empty. */
  keepInput(leftover: string): void;
  /** Takes every later paste without drawing it, so the loop never sees its text echoed. */
  hidePastes(): void;
  /** Draws a paste only once the returned release runs: until then the loop waits for its echo. */
  holdEcho(): () => void;
  /** Leaves the next `count` presses of Enter unanswered, every later one by default: the line stays. */
  ignoreEnter(count?: number): void;
  /** Draws a numbered selector under the input line, until `clearModal`. */
  showModal(): void;
  clearModal(): void;
  /** Shows a starting banner and no input box until `finishStarting`, as a program that has just started. */
  startUp(): void;
  finishStarting(): void;
  /** Runs `listener` with each turn the agent takes, when Enter submits its input line. */
  onTurn(listener: (text: string) => void): void;
  /** Runs once, when the next paste lands, before the program answers it. */
  onNextPaste(run: () => void): void;
  /**
   * Reads every later write in pieces of `size` bytes, answering each piece before the next arrives, as a
   * program whose reads return part of what the PTY holds.
   */
  readInPieces(size: number): void;
}

/** The program's edge to its terminal: what it draws on it, and the hook that hands it what is written to it. */
export interface AgentHost {
  /** The program writes `chunk` to its terminal. */
  emit(chunk: Uint8Array): void;
  /** Runs `onInput` with every write the terminal receives. */
  runProgram(onInput: (bytes: Uint8Array) => void): void;
}

export interface AgentProgramOptions {
  readonly host: AgentHost;
  /** Runs with each closed paste's text, as the bytes landed, before the program answers it. */
  onPaste(text: string): void;
}

/** Starts the program in the terminal and hands back the controls a test fails it with. */
export function runAgentProgram(options: AgentProgramOptions): AgentControls {
  const state = createState(options);
  state.host.runProgram((bytes: Uint8Array): void => {
    readWrite(state, bytes);
  });
  draw(state);
  return controlsOf(state);
}
