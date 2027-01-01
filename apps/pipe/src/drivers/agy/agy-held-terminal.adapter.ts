/*
 * AGY's terminal, as this adapter has it. The pipe starts AGY and holds the terminal it runs on
 * (`pipe-child-start.adapter.ts`); what comes back is a program with an input to type on and an output to read. The
 * adapter can type keys and read what is drawn. It cannot open a terminal, size one or keep one past the program.
 */

/** What the pipe's start gives back for the AGY it started on the terminal it holds. */
interface HeldProgram {
  /** What is written here is typed. */
  readonly input: { write(bytes: Uint8Array): void | Promise<void> } | undefined;
  /** What the program draws, as the terminal gives it. */
  readonly output?: AsyncIterable<Uint8Array> | undefined;
  readonly exited: Promise<unknown>;
  signal(signal: string): void;
}

/** The keys side of that terminal. */
interface HeldTerminal {
  /** Whether nothing more can be typed: the program ended, or this side hung up. */
  readonly isClosed: boolean;
  write(keys: string): void;
  /** Hangs up, as closing a terminal window does. The pipe lets go of the terminal when the program ends. */
  close(): void;
}

interface Watching {
  /** Each piece the program draws, in order. */
  show(bytes: Uint8Array): void;
  /** Reading or typing failed after it had begun. */
  lost(error: unknown): void;
}

function holdTerminal(program: HeldProgram, watching: Watching): HeldTerminal {
  const { input, output } = program;
  if (input === undefined || output === undefined) {
    throw new Error("The pipe gave no terminal");
  }
  let isClosed = false;
  const end = (): void => {
    isClosed = true;
  };
  program.exited.then(end, end);
  const read = async (): Promise<void> => {
    for await (const bytes of output) {
      watching.show(bytes);
    }
  };
  read().catch(watching.lost);
  const encoder = new TextEncoder();
  return {
    get isClosed(): boolean {
      return isClosed;
    },
    write(keys: string): void {
      const written = input.write(encoder.encode(keys));
      if (written instanceof Promise) {
        written.catch((error: unknown) => {
          end();
          watching.lost(error);
        });
      }
    },
    close(): void {
      if (isClosed) {
        return;
      }
      end();
      program.signal("SIGHUP");
    },
  };
}

export { type HeldProgram, type HeldTerminal, holdTerminal };
