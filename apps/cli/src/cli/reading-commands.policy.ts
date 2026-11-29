import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { buildList, type ListCommand } from "./list-command.policy.ts";
import { buildResolve, type ResolveCommand } from "./resolve-command.policy.ts";
import { buildTop, type TopCommand } from "./top-command.policy.ts";

/*
 * The commands that read what the seats are doing and using, each built from its words here rather than in the
 * command line's one switch: `list`, `seatUsage`, `activityHistory`, `top`, and `resolve`, which reads which seat
 * runs a session reference.
 */

const SINCE_REASON = "--since takes a positive number of minutes";

/** `seatUsage [<seat>...]` as parsed: the seats named, or none for every seat the daemon runs. */
interface SeatUsageCommand {
  readonly name: "seatUsage";
  readonly seats: readonly string[];
}

/** `activityHistory [<seat>...] [--since <minutes>]` as parsed: the seats named, and the minutes asked, if any. */
interface ActivityHistoryCommand {
  readonly name: "activityHistory";
  readonly seats: readonly string[];
  readonly sinceMinutes: number | undefined;
}

type ReadingCommand = ListCommand | SeatUsageCommand | ActivityHistoryCommand | TopCommand | ResolveCommand;
type ReadingName = ReadingCommand["name"];

function buildActivityHistory(tokens: CommandTokens): Result<ActivityHistoryCommand, string> {
  const since = tokens.values.get("--since");
  if (since === undefined) {
    return ok({ name: "activityHistory", seats: tokens.operands, sinceMinutes: undefined });
  }
  const minutes = Number(since);
  if (since.trim().length === 0 || !Number.isFinite(minutes) || minutes <= 0) {
    return err(SINCE_REASON);
  }
  return ok({ name: "activityHistory", seats: tokens.operands, sinceMinutes: minutes });
}

/** Each reading command's builder, by its name. */
const READING_BUILDERS: {
  readonly [Name in ReadingName]: (tokens: CommandTokens) => Result<ReadingCommand, string>;
} = {
  list: buildList,
  seatUsage: (tokens: CommandTokens) => ok({ name: "seatUsage", seats: tokens.operands }),
  activityHistory: buildActivityHistory,
  top: buildTop,
  resolve: buildResolve,
};

function isReadingName(name: string): name is ReadingName {
  return Object.hasOwn(READING_BUILDERS, name);
}

/** The reading command the words come to, or why they come to none. */
function buildReading(name: ReadingName, tokens: CommandTokens): Result<ReadingCommand, string> {
  return READING_BUILDERS[name](tokens);
}

export type { ActivityHistoryCommand, ReadingCommand, SeatUsageCommand };
export { buildReading, isReadingName };
