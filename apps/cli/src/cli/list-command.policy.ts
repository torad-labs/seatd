import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { DEFAULT_LEVELS, ROSTER_LEVELS, type RosterLevel } from "../roster/roster-groups.policy.ts";
import type { CommandTokens } from "./command-tokens.policy.ts";

/** What `--by none` asks for: no groups, one flat table. */
const FLAT = "none";
/** How many levels `--by` may name, joined by a comma. */
const MOST_LEVELS = 2;
const BY_REASON = "--by takes repo, work or group, two of them joined by a comma, or none";

function isLevel(word: string): word is RosterLevel {
  const levels: readonly string[] = ROSTER_LEVELS;
  return levels.includes(word);
}

/** The levels `--by` names, outermost first, or why it names none this build can group by. */
export function levelsOf(by: string): Result<readonly RosterLevel[], string> {
  if (by === FLAT) {
    return ok([]);
  }
  const words = by.split(",");
  const levels = words.filter(isLevel);
  if (
    levels.length !== words.length ||
    levels.length > MOST_LEVELS ||
    new Set(levels).size !== levels.length
  ) {
    return err(BY_REASON);
  }
  return ok(levels);
}

/** `list [--by <levels>]` as parsed: the levels the seats are grouped by, none for the flat table. */
export interface ListCommand {
  readonly name: "list";
  readonly levels: readonly RosterLevel[];
}

export function buildList(tokens: CommandTokens): Result<ListCommand, string> {
  const by = tokens.values.get("--by");
  if (by === undefined) {
    return ok({ name: "list", levels: DEFAULT_LEVELS });
  }
  const levels = levelsOf(by);
  if (!levels.ok) {
    return levels;
  }
  return ok({ name: "list", levels: levels.value });
}
