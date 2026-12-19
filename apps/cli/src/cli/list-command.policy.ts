import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { parseSeatKind, type SeatKind } from "@seatd/protocol/seat-classification";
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

/** `list [--by <levels>] [--kind <kind>] [--exclude-ephemeral]` as parsed. */
export interface ListCommand {
  readonly name: "list";
  readonly levels: readonly RosterLevel[];
  readonly kind: SeatKind | undefined;
  readonly shouldExcludeEphemeral: boolean;
}

export function buildList(tokens: CommandTokens): Result<ListCommand, string> {
  const by = tokens.values.get("--by");
  let levels: readonly RosterLevel[] = DEFAULT_LEVELS;
  if (by !== undefined) {
    const parsedLevels = levelsOf(by);
    if (!parsedLevels.ok) {
      return parsedLevels;
    }
    levels = parsedLevels.value;
  }
  const rawKind = tokens.values.get("--kind");
  let kind: SeatKind | undefined;
  if (rawKind !== undefined) {
    const parsedKind = parseSeatKind(rawKind);
    if (!parsedKind.ok) {
      return err(`--kind: ${parsedKind.error.reason}`);
    }
    kind = parsedKind.value;
  }
  return ok({
    name: "list",
    levels,
    kind,
    shouldExcludeEphemeral: tokens.switches.has("--exclude-ephemeral"),
  });
}
