/*
 * A program in a seat's terminal that behaves like Claude Code's prompt box at the byte level, for the turn inbox's
 * tests: it draws the box between two rules with the prompt, scrolled to its last rows past what the screen lets it
 * show; takes a bracketed paste whole, or folds it into `[Pasted text #N +K lines]` past Claude Code's fold rule;
 * erases one character, or a whole marker, per DEL; takes Enter as a turn, or queues it while a turn runs; stops the
 * running turn on Escape; draws a numbered dialog instead of its box when a test opens one; and puts the messages it
 * queued back into the box on a test's call, as Claude Code does. It keeps every key it was given.
 */

import { frameBytes, screenOf } from "./_claude-box-screen.ts";

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ESCAPE = "\u001b";
const ENTER = "\r";
const DELETE = "\u007f";
const FOLD_CHARS = 800;
const FOLD_NEWLINES = 2;
const TAB_AS_SPACES = "    ";
const MARKER_AT_END = /(?<before>^|\s)\[Pasted text #\d+(?: \+\d+ lines)?\]$/u;

interface ClaudeBoxOptions {
  readonly columns: number;
  readonly rows: number;
  /** The session's name, drawn in the box's top rule as Claude Code draws a named session's. */
  readonly sessionName?: string | undefined;
  emit(chunk: Uint8Array): void;
}

/** What a test sees of the program and does to it, beside the bytes it writes. */
interface ClaudeBox {
  /** The bytes the terminal received. */
  input(bytes: Uint8Array): void;
  /** Draws the program as it stands, once somebody reads its terminal. */
  begin(): void;
  /** Every string of keys the program was given, in order, whole as it arrived. */
  received(): readonly string[];
  /** What the box holds now. */
  box(): string;
  /** The turns it took, in order. */
  turns(): readonly string[];
  /** The messages queued behind a running turn. */
  queued(): readonly string[];
  /** How many Escape presses reached it, and how many keys went into a dialog. */
  escapes(): number;
  keysIntoDialog(): number;
  setWorking(isWorking: boolean): void;
  showDialog(isShown: boolean): void;
  /** The program has just started: a banner and no box. */
  setStarting(isStarting: boolean): void;
  /** He types at the desk: the box holds `text` now. */
  setBox(text: string): void;
  /** Claude Code moves every queued message back into the box, joined by newlines in front of what is there. */
  moveQueuedBack(): void;
  /** The running turn ends and the queued messages run. */
  finishTurn(): void;
  /** A leading `!` is a mode switch the box does not show, as Claude Code's is. */
  enableShellMode(): void;
  /** The next Enter opens the idle-return dialog instead of taking the message. */
  openDialogOnNextEnter(): void;
  /** Runs after the program has taken each string of keys, as a dialog opening because of them would. */
  afterInput(listener: (keys: string) => void): void;
}

interface Program {
  readonly options: ClaudeBoxOptions;
  readonly decoder: TextDecoder;
  readonly seen: string[];
  readonly turns: string[];
  queue: string[];
  buffer: string;
  unread: string;
  isInPaste: boolean;
  isWorking: boolean;
  isDialogShown: boolean;
  isStarting: boolean;
  isShellMode: boolean;
  hasShellMode: boolean;
  isDialogOnEnter: boolean;
  pastes: number;
  escapes: number;
  dialogKeys: number;
  readonly listeners: ((keys: string) => void)[];
}

function draw(program: Program): void {
  program.options.emit(frameBytes(screenOf({ ...program.options, ...program })));
}

function newlinesIn(text: string): number {
  return text.split("\n").length - 1;
}

/** What a paste puts in the box: its text with tabs as spaces, or the marker a long one folds into. */
function pasteAs(program: Program, raw: string): string {
  const text = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll("\t", TAB_AS_SPACES);
  if (text.length > FOLD_CHARS || newlinesIn(text) > FOLD_NEWLINES) {
    program.pastes += 1;
    return `[Pasted text #${program.pastes} +${newlinesIn(text)} lines]`;
  }
  return text;
}

function insert(program: Program, text: string): void {
  if (program.hasShellMode && program.buffer === "" && !program.isShellMode && text.startsWith("!")) {
    program.isShellMode = true;
    program.buffer = text.slice(1);
    return;
  }
  program.buffer += text;
}

function erase(program: Program): void {
  if (program.buffer === "" && program.isShellMode) {
    program.isShellMode = false;
    return;
  }
  const marker = MARKER_AT_END.exec(program.buffer);
  if (marker === null) {
    program.buffer = program.buffer.slice(0, -1);
    return;
  }
  program.buffer = program.buffer.slice(0, marker.index + (marker.groups?.before ?? "").length);
}

function enter(program: Program): void {
  if (program.buffer === "") {
    return;
  }
  if (program.isDialogOnEnter) {
    program.isDialogOnEnter = false;
    program.isDialogShown = true;
    return;
  }
  let text = program.buffer;
  if (program.isShellMode) {
    text = `!${text}`;
  }
  program.buffer = "";
  program.isShellMode = false;
  if (program.isWorking) {
    program.queue.push(text);
    return;
  }
  program.turns.push(text);
}

/** One key the program takes: the dialog takes it and nothing is typed; otherwise the box does. */
function key(program: Program, character: string): void {
  if (program.isDialogShown) {
    program.dialogKeys += 1;
    return;
  }
  if (character === DELETE) {
    erase(program);
  } else if (character === ENTER) {
    enter(program);
  } else if (character === ESCAPE) {
    program.escapes += 1;
    program.isWorking = false;
  } else if (character >= " ") {
    insert(program, character);
  }
}

/** Reads what has arrived: a paste once its end arrives, or one key at a time. */
function consume(program: Program): void {
  for (;;) {
    if (program.isInPaste) {
      const close = program.unread.indexOf(PASTE_END);
      if (close === -1) {
        return;
      }
      const text = program.unread.slice(0, close);
      program.unread = program.unread.slice(close + PASTE_END.length);
      program.isInPaste = false;
      if (program.isDialogShown) {
        program.dialogKeys += 1;
      } else {
        insert(program, pasteAs(program, text));
      }
    } else if (program.unread.startsWith(PASTE_START)) {
      program.unread = program.unread.slice(PASTE_START.length);
      program.isInPaste = true;
    } else if (program.unread === "") {
      return;
    } else {
      const [character] = program.unread;
      program.unread = program.unread.slice(character?.length ?? 1);
      key(program, character ?? "");
    }
  }
}

function controlsOf(program: Program): Omit<ClaudeBox, "input"> {
  return {
    begin: (): void => draw(program),
    received: (): readonly string[] => program.seen,
    box: (): string => program.buffer,
    turns: (): readonly string[] => program.turns,
    queued: (): readonly string[] => program.queue,
    escapes: (): number => program.escapes,
    keysIntoDialog: (): number => program.dialogKeys,
    setWorking: (isWorking: boolean): void => {
      program.isWorking = isWorking;
      draw(program);
    },
    setStarting: (isStarting: boolean): void => {
      program.isStarting = isStarting;
      draw(program);
    },
    showDialog: (isShown: boolean): void => {
      program.isDialogShown = isShown;
      draw(program);
    },
    setBox: (text: string): void => {
      program.buffer = text;
      draw(program);
    },
    moveQueuedBack: (): void => {
      program.buffer = [...program.queue, program.buffer].filter((part) => part !== "").join("\n");
      program.queue = [];
      draw(program);
    },
    finishTurn: (): void => {
      program.isWorking = false;
      program.turns.push(...program.queue);
      program.queue = [];
      draw(program);
    },
    enableShellMode: (): void => {
      program.hasShellMode = true;
    },
    openDialogOnNextEnter: (): void => {
      program.isDialogOnEnter = true;
    },
    afterInput: (listener: (keys: string) => void): void => {
      program.listeners.push(listener);
    },
  };
}

function createClaudeBox(options: ClaudeBoxOptions): ClaudeBox {
  const program: Program = {
    options,
    decoder: new TextDecoder(),
    seen: [],
    turns: [],
    queue: [],
    buffer: "",
    unread: "",
    isInPaste: false,
    isWorking: false,
    isDialogShown: false,
    isStarting: false,
    isShellMode: false,
    hasShellMode: false,
    isDialogOnEnter: false,
    pastes: 0,
    escapes: 0,
    dialogKeys: 0,
    listeners: [],
  };
  draw(program);
  return {
    input: (bytes: Uint8Array): void => {
      const text = program.decoder.decode(bytes, { stream: true });
      program.seen.push(text);
      program.unread += text;
      consume(program);
      draw(program);
      for (const listener of program.listeners) {
        listener(text);
      }
    },
    ...controlsOf(program),
  };
}

export type { ClaudeBox, ClaudeBoxOptions };
export { createClaudeBox };
