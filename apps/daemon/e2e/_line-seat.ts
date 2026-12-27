import type { SeatExit, SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { BootOptions } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const DELETE = "\u007f";
const FIRST_PID = 920_000_000;
/** Claude Code's input box, as its harness profile describes it: a rule above and below the prompt's row. */
const BOX_WIDTH = 20;
const BOX_RULE = "─".repeat(BOX_WIDTH);
const BOX_PROMPT = "❯ ";

/**
 * A seat process that keeps one input line: a bracketed paste or typed characters add to it, a control key
 * adds nothing, and Enter sends it and leaves it empty. It draws the line in Claude Code's input box as it
 * starts, as a claude seat does, and redraws the screen as that box alone after each write, unless its echo is
 * held. Only SIGKILL ends it, as with the sim backend.
 */
function createLineSeat(pid: number): { readonly controls: LineSeat; readonly seatProcess: SeatProcess } {
  const typed: string[] = [];
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let line = "";
  let isEchoHeld = false;
  let listener: ((chunk: Uint8Array) => void) | undefined;
  let resolveExit: (exit: SeatExit) => void = () => undefined;
  const exited = new Promise<SeatExit>((resolve) => {
    resolveExit = resolve;
  });

  const redraw = (): void => {
    if (!isEchoHeld) {
      listener?.(encoder.encode(`${CLEAR_SCREEN}${BOX_RULE}\r\n${BOX_PROMPT}${line}\r\n${BOX_RULE}`));
    }
  };
  const edit = (keys: string): void => {
    if (keys.startsWith(PASTE_START) && keys.endsWith(PASTE_END)) {
      line += keys.slice(PASTE_START.length, -PASTE_END.length);
      return;
    }
    for (const key of keys) {
      if (key === ENTER) {
        line = "";
      } else if (key >= " " && key !== DELETE) {
        line += key;
      }
    }
  };

  return {
    controls: {
      typed,
      holdEcho: (): void => {
        isEchoHeld = true;
      },
      releaseEcho: (): void => {
        isEchoHeld = false;
        redraw();
      },
    },
    seatProcess: {
      pid,
      exited,
      write: (bytes: Uint8Array): WriteOutcome => {
        const keys = decoder.decode(bytes);
        typed.push(keys);
        edit(keys);
        redraw();
        return ok();
      },
      resize: () => undefined,
      signal: (signal: SeatSignal): void => {
        if (signal === "SIGKILL") {
          resolveExit({ code: undefined, signal });
        }
      },
      onData: (next: (chunk: Uint8Array) => void): void => {
        listener = next;
        // The first frame reaches the screen once the daemon has finished taking the process in.
        queueMicrotask(redraw);
      },
      [Symbol.dispose]: () => undefined,
    },
  };
}

/** The seat name the daemon put in the process's environment, or a placeholder where it put none. */
function seatNameOf(env: Readonly<Record<string, string | undefined>>): string {
  return env.TORAD_SEAT ?? "unnamed";
}

export /** One fake seat's controls: what it was sent, and its echo. */
interface LineSeat {
  /** Every write the seat received, decoded, one entry per write, in the order they arrived. */
  readonly typed: string[];
  /** Stops showing the input line, as a harness too busy to redraw would. */
  holdEcho(): void;
  /** Shows the input line as it is now, and after every write from here on. */
  releaseEcho(): void;
}

export /** A launcher of line seats, each reachable by the seat name it was started under. */
function lineSeatLauncher(seats: Map<string, LineSeat>): NonNullable<BootOptions["launcher"]> {
  let nextPid = FIRST_PID;
  return () => ({
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const { controls, seatProcess } = createLineSeat(nextPid);
      nextPid += 1;
      seats.set(seatNameOf(spec.env), controls);
      return Promise.resolve(ok(seatProcess));
    },
  });
}

export function pasteOf(text: string): string {
  return `${PASTE_START}${text}${PASTE_END}`;
}

export const ENTER = "\r";
