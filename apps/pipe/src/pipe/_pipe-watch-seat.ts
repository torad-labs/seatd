import { pipeBindings } from "../composition/pipe-bindings.ts";
import { createOpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/* A seat's turn watch over stand-in programs: what each program writes, and every line Desktop is handed. */

const encoder = new TextEncoder();
const LAST_LINE_WAIT_MS = 2000;
const CANCELLED = '{"type":"control_cancel_request"';
const STOPPED = '{"type":"result","subtype":"error_during_execution","is_error":true';
const IDLE = '{"type":"system","subtype":"session_state_changed","state":"idle"';

interface Program {
  readonly child: PipeChild;
  say(line: string): void;
  stop(): void;
}

function createProgram(pid: number): Program {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const output = new ReadableStream<Uint8Array>({
    start: (started: ReadableStreamDefaultController<Uint8Array>): void => {
      controller = started;
    },
  });
  const child: PipeChild = {
    pid,
    exited: Promise.withResolvers<never>().promise,
    signal: (): void => undefined,
    input: undefined,
    output,
  };
  return {
    child,
    say: (line: string): void => controller?.enqueue(encoder.encode(`${line}\n`)),
    stop: (): void => controller?.close(),
  };
}

interface Seat {
  lines(): readonly string[];
  attach(program: Program): void;
  /** Desktop sends a message to the running program. */
  admit(line: string): void;
  /**
   * Every line Desktop was handed, once `last` is among them. A program's lines are read only after the program
   * before it is read to its end and closed, so a line of the newest program proves all before it are settled.
   */
  linesThrough(last: string): Promise<readonly string[]>;
  isTurnOpen(): boolean;
  /** Whether a turn was open, each time whoever keeps the open state was told: the meter's edge. */
  openSaid(): readonly boolean[];
}

function createSeat(): Seat {
  const written: string[] = [];
  const openSaid: boolean[] = [];
  let watch: ReturnType<typeof createOpenTurnWatch> | undefined;
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      written.push(new TextDecoder().decode(bytes));
    },
    { onLine: (line: string): void => watch?.onChildLine(line) },
  );
  watch = createOpenTurnWatch(stdout, {
    frames: pipeBindings.process.desktop.frames,
    uuid: () => "uuid-1",
    onUsage: (_line: string, usage: { readonly isOpen: boolean }): void => {
      openSaid.push(usage.isOpen);
    },
  });
  const lines = (): readonly string[] =>
    written
      .join("")
      .split("\n")
      .filter((line) => line.length > 0);
  return {
    lines,
    attach: (program: Program): void => watch.attach(program.child),
    admit: (line: string): void => {
      watch.onUserLine(line);
    },
    isTurnOpen: (): boolean => watch.isTurnOpen(),
    openSaid: (): readonly boolean[] => openSaid,
    linesThrough: async (last: string): Promise<readonly string[]> => {
      for (let waited = 0; waited < LAST_LINE_WAIT_MS && !lines().includes(last); waited += 1) {
        await Bun.sleep(1);
      }
      return lines();
    },
  };
}

/** Each line Desktop was handed, with the two lines the launcher adds for a stopped turn named. */
function handed(lines: readonly string[]): readonly string[] {
  return lines.map((line) => {
    if (line.startsWith(STOPPED)) {
      return "stopped";
    }
    if (line.startsWith(IDLE)) {
      return "idle";
    }
    if (line.startsWith(CANCELLED)) {
      return "cancelled";
    }
    return line;
  });
}

async function settle(): Promise<void> {
  await Bun.sleep(1);
}

export type { Program };
export { createProgram, createSeat, handed, settle };
