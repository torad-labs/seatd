import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { DEFAULT_LEVELS, type RosterLevel } from "../roster/roster-groups.policy.ts";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { levelsOf } from "./list-command.policy.ts";

/** How often the view reads the daemon again when `--interval` is not given. */
const DEFAULT_INTERVAL_SECONDS = 2;
/** The shortest interval taken: often enough to watch, seldom enough to leave the daemon to its seats. */
const LEAST_INTERVAL_SECONDS = 0.5;
const MS_PER_SECOND = 1000;
const INTERVAL_REASON = `--interval takes a number of seconds, at least ${LEAST_INTERVAL_SECONDS}`;
/** Why `top` refuses `--json`, and where a script finds the seats instead. */
const TOP_JSON_REASON =
  "top draws a live view on a terminal and prints no JSON; seatd list --json prints the seats";
/** Why `top` refuses when it has no terminal to draw on, and where the seats are printed instead. */
const TOP_TERMINAL_REASON =
  "top draws a live view and needs a terminal; seatd list prints the seats in a pipe";

/** `top [--by <levels>] [--interval <seconds>]` as parsed: how the seats are grouped, and how often it reads. */
interface TopCommand {
  readonly name: "top";
  readonly levels: readonly RosterLevel[];
  readonly intervalMs: number;
}

function intervalMsOf(interval: string | undefined): Result<number, string> {
  if (interval === undefined) {
    return ok(DEFAULT_INTERVAL_SECONDS * MS_PER_SECOND);
  }
  const seconds = Number(interval);
  if (interval.trim().length === 0 || !Number.isFinite(seconds) || seconds < LEAST_INTERVAL_SECONDS) {
    return err(INTERVAL_REASON);
  }
  return ok(seconds * MS_PER_SECOND);
}

function buildTop(tokens: CommandTokens): Result<TopCommand, string> {
  const by = tokens.values.get("--by");
  let levels: readonly RosterLevel[] = DEFAULT_LEVELS;
  if (by !== undefined) {
    const named = levelsOf(by);
    if (!named.ok) {
      return named;
    }
    levels = named.value;
  }
  const intervalMs = intervalMsOf(tokens.values.get("--interval"));
  if (!intervalMs.ok) {
    return intervalMs;
  }
  return ok({ name: "top", levels, intervalMs: intervalMs.value });
}

export type { TopCommand };
export { buildTop, TOP_JSON_REASON, TOP_TERMINAL_REASON };
