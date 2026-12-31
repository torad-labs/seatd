import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  SCOPED_FILTER_KINDS,
  type ScopedFilterKind,
  type SubscribeEventsFilter,
} from "@seatd/protocol/subscribe-events-filter";
import { SEAT_SUBSCRIBE_FILTER_EVENTS, type SeatSubscribeFilterEvent } from "@seatd/protocol/verbs-streams";
import type { CommandTokens } from "./command-tokens.policy.ts";

/*
 * `subscribe` narrowed: on one seat, `--events` filters the seat's event stream at the daemon socket boundary; on
 * `--group` or `--all`, `--events` names the scoped kinds wanted, `--requester` the principal whose seats are wanted,
 * and `--assessed` asks that activity events also say what the daemon assessed.
 */

function isFilterKind(word: string): word is ScopedFilterKind {
  const kinds: readonly string[] = SCOPED_FILTER_KINDS;
  return kinds.includes(word);
}

function isSeatFilterEvent(word: string): word is SeatSubscribeFilterEvent {
  const kinds: readonly string[] = SEAT_SUBSCRIBE_FILTER_EVENTS;
  return kinds.includes(word);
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

/** The single-seat `--events` filter list, or undefined when `--events` is omitted. */
export function parseSeatSubscribeFilter(
  tokens: CommandTokens,
): Result<readonly SeatSubscribeFilterEvent[] | undefined, string> {
  if (tokens.values.get("--requester") !== undefined || tokens.switches.has("--assessed")) {
    return err("subscribe --requester and --assessed are for --group or --all, not one seat");
  }
  const raw = tokens.values.get("--events");
  if (raw === undefined) {
    return ok(undefined);
  }
  const events: SeatSubscribeFilterEvent[] = [];
  for (const word of raw.split(",")) {
    if (!isSeatFilterEvent(word)) {
      return err(
        `--events for a seat takes ${SEAT_SUBSCRIBE_FILTER_EVENTS.join(", ")}, comma-separated, not ${JSON.stringify(word)}`,
      );
    }
    if (events.includes(word)) {
      return err(`--events names ${word} twice`);
    }
    events.push(word);
  }
  return ok(events);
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
