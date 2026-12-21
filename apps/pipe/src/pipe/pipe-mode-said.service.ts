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
  /**
   * A program's own output begins: it has said nothing yet, and what it says counts once no replacement is still
   * owed the start of its own output.
   */
  restart(): void;
}

function createModeSaidBuffer(): ModeSaidBuffer {
  let said: string | undefined;
  /*
   * How many programs the record has moved on to whose own output has not begun yet. Replacements can stack: the
   * stream read here is still the first program's while a second and a third have already been started, and each
   * one's `attachStream` accounts for one of them. A word counts only once no start is owed, so the stream being
   * read is the program the record is of. Not to be confused with the frames the launcher owes Desktop
   * (`ledger.owed`): this counts programs, not frames.
   */
  let owedStarts = 0;
  return {
    note: (line: string): void => {
      if (owedStarts === 0) {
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
      owedStarts += 1;
    },
    restart: (): void => {
      said = undefined;
      owedStarts = Math.max(owedStarts - 1, 0);
    },
  };
}

export type { ModeSaidBuffer };
export { createModeSaidBuffer };
