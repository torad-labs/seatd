import { createLatestAccepted, type LatestAccepted } from "./pipe-latest-accepted.policy.ts";

/*
 * Desktop's stateful control lines a program accepted, kept for the program that replaces it. A line sets one or more
 * pieces of the session's state, each under a key, and a later line takes over only the keys it sets itself: turning
 * Ultracode off does not lose the effort set before it.
 */

interface Asked {
  readonly line: Uint8Array;
  readonly at: number;
}

/** A line, and which of the keys it set it still holds. */
interface KeptLine {
  readonly line: Uint8Array;
  readonly keys: ReadonlySet<string>;
}

interface KeptLines {
  /** `line`, which sets `keys`, was asked now. Gives what its acceptance does: says which of them it holds. */
  ask(line: Uint8Array, keys: readonly string[]): () => readonly string[];
  /** The lines that hold something, in the order they were asked. */
  held(): readonly KeptLine[];
}

function createKeptLines(): KeptLines {
  const latest = new Map<string, LatestAccepted<Asked>>();
  let count = 0;
  return {
    ask: (line: Uint8Array, keys: readonly string[]): (() => readonly string[]) => {
      count += 1;
      const asked: Asked = { line, at: count };
      const holds = keys.map((key) => {
        const kept = latest.get(key) ?? createLatestAccepted<Asked>();
        latest.set(key, kept);
        return { key, hold: kept.ask(asked) };
      });
      return (): readonly string[] => holds.filter(({ hold }) => hold()).map(({ key }) => key);
    },
    held: (): readonly KeptLine[] => {
      const held = new Map<Asked, Set<string>>();
      for (const [key, kept] of latest) {
        const asked = kept.current();
        if (asked !== undefined) {
          held.set(asked, (held.get(asked) ?? new Set<string>()).add(key));
        }
      }
      return [...held]
        .toSorted(([earlier], [later]) => earlier.at - later.at)
        .map(([{ line }, keys]) => ({ line, keys }));
    },
  };
}

export type { KeptLines };
export { createKeptLines };
