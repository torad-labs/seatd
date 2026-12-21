import { permissionModeSaidBy } from "./pipe-permission-mode.policy.ts";

/*
 * What the running program has said of its own permission mode, kept for the one watch that reads it
 * (`pipe-mode-watch.service.ts`) until it asks. The stream it is read from is that program's own, and it may still
 * be draining long after its replacement started and took over Desktop's input: a word of a program that has been
 * replaced is nobody's mode, so it ends with the program, not with the end of its output.
 */

interface ModeSaidBuffer {
  /** Reads `line` for the mode the program says it is in; a program that has been replaced says nothing. */
  note(line: string): void;
  /** What the program said of its mode since this was last asked. */
  take(): string | undefined;
  /** The program has been replaced: nothing its draining output says from here is the session's mode. */
  end(): void;
  /** A replacement's own output begins: it has said nothing yet, and what it says counts. */
  restart(): void;
}

function createModeSaidBuffer(): ModeSaidBuffer {
  let said: string | undefined;
  let isEnded = false;
  return {
    note: (line: string): void => {
      if (!isEnded) {
        said = permissionModeSaidBy(line) ?? said;
      }
    },
    take: (): string | undefined => {
      const taken = said;
      said = undefined;
      return taken;
    },
    end: (): void => {
      said = undefined;
      isEnded = true;
    },
    restart: (): void => {
      said = undefined;
      isEnded = false;
    },
  };
}

export type { ModeSaidBuffer };
export { createModeSaidBuffer };
