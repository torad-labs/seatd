import { isJsonRecord } from "#kernel/json-shape.ts";
import type { SessionNaming } from "./harness.types.ts";

/*
 * Which of a session's names a person gave (docs/architecture.md section 2). A harness keeps its names as JSON
 * lines: Claude Code's `custom-title` entries in the session's transcript, which `--name` and `/rename` write and
 * its automatic `ai-title` never matches; Codex's `thread_name` lines in its session index, whose first line for a
 * session is Codex's automatic title and whose later lines a person's renames. The profile says which is which.
 */

function parsedLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) {
      // A line the harness is still writing, or one that is no JSON, names nothing.
      return undefined;
    }
    throw error;
  }
}

/** One name a harness kept: the session it names, and the name. */
interface NamedEntry {
  readonly session: string;
  readonly name: string;
}

/** The names `lines` hold, oldest first: each line that matches the profile's name entry, with its session and name. */
function namedEntriesIn(naming: SessionNaming, lines: readonly string[]): readonly NamedEntry[] {
  return lines.flatMap((line): NamedEntry[] => {
    const entry = parsedLine(line);
    if (!isJsonRecord(entry)) {
      return [];
    }
    const session = entry[naming.sessionField];
    const name = entry[naming.nameField];
    const isMatch = Object.entries(naming.match).every(([key, value]) => entry[key] === value);
    if (isMatch && typeof session === "string" && typeof name === "string" && name.trim().length > 0) {
      return [{ session, name }];
    }
    return [];
  });
}

/**
 * The name a person gave the session, when its newest name is one: undefined when it has none, when its newest is
 * one of the seat's own names (`seatNames`, which seatd gave it), or when its only name is the harness's own title.
 * The harness's own is the first name that is not one of the seat's, where the profile says a first entry is the
 * harness's, since seatd may have named the session before the harness titled it.
 */
function personNameOf(
  naming: SessionNaming,
  known: { readonly names: readonly string[]; readonly seatNames: ReadonlySet<string> },
): string | undefined {
  const { seatNames, names: kept } = known;
  let names = kept;
  if (naming.isFirstEntryOwn) {
    const own = names.findIndex((name) => !seatNames.has(name));
    if (own !== -1) {
      names = names.toSpliced(own, 1);
    }
  }
  const newest = names.at(-1);
  if (newest === undefined || seatNames.has(newest)) {
    return undefined;
  }
  return newest;
}

export type { NamedEntry };
export { namedEntriesIn, personNameOf };
