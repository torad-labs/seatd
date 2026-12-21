import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  SCOPED_FILTER_KINDS,
  type ScopedFilterKind,
  type SubscribeEventsFilter,
} from "@seatd/protocol/subscribe-events-filter";
import type { CommandTokens } from "./command-tokens.policy.ts";

/*
 * `subscribe --group|--all` narrowed: `--events` names the kinds wanted, comma-separated, and `--requester` the
 * principal whose seats are wanted, as `seatd list` shows a seat's requester. Either one alone, both, or neither.
 * `--assessed` asks that activity events also say what the daemon assessed.
 */

function isFilterKind(word: string): word is ScopedFilterKind {
  return SCOPED_FILTER_KINDS.some((kind: ScopedFilterKind): boolean => kind === word);
}

function parseEvents(raw: string | undefined): Result<readonly ScopedFilterKind[] | undefined, string> {
  if (raw === undefined) {
    return ok(undefined);
  }
  const kinds: ScopedFilterKind[] = [];
  for (const word of raw.split(",")) {
    if (!isFilterKind(word)) {
      return err(
        `--events takes ${SCOPED_FILTER_KINDS.join(", ")}, comma-separated, not ${JSON.stringify(word)}`,
      );
    }
    if (kinds.includes(word)) {
      return err(`--events names ${word} twice`);
    }
    kinds.push(word);
  }
  return ok(kinds);
}

/** The filter the flags name, or undefined when they name none. */
export function parseSubscribeFilter(
  tokens: CommandTokens,
): Result<SubscribeEventsFilter | undefined, string> {
  const kinds = parseEvents(tokens.values.get("--events"));
  if (!kinds.ok) {
    return kinds;
  }
  const requester = tokens.values.get("--requester");
  if (requester?.length === 0) {
    return err("--requester requires a principal, such as host or seat:<name>");
  }
  let filter: SubscribeEventsFilter | undefined;
  if (kinds.value !== undefined) {
    filter = { kinds: kinds.value };
  }
  if (requester !== undefined) {
    filter = { ...filter, requester };
  }
  if (tokens.switches.has("--assessed")) {
    filter = { ...filter, assessed: true };
  }
  return ok(filter);
}
