import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { SubscribeEventsFilter } from "@seatd/protocol/subscribe-events-filter";
import type { SeatSubscribeFilterEvent } from "@seatd/protocol/verbs-streams";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseSilentFor } from "./silent-for.policy.ts";
import { parseSeatSubscribeFilter, parseSubscribeFilter } from "./subscribe-filter.policy.ts";
import { type MemoryLevels, parseMemoryLevels } from "./subscribe-memory.policy.ts";

interface Narrowing {
  readonly silentForMs: number | undefined;
  readonly seatEvents: readonly SeatSubscribeFilterEvent[] | undefined;
  readonly filter: SubscribeEventsFilter | undefined;
}

/** `--silent-for` and single-seat `--events`, or the scoped filter for `--group` / `--all`. */
function narrowingOf(tokens: CommandTokens, seat: string | undefined): Result<Narrowing, string> {
  const silentForMs = parseSilentFor(tokens);
  if (!silentForMs.ok) {
    return silentForMs;
  }
  if (seat !== undefined) {
    const seatEvents = parseSeatSubscribeFilter(tokens);
    if (!seatEvents.ok) {
      return seatEvents;
    }
    return ok({ silentForMs: silentForMs.value, seatEvents: seatEvents.value, filter: undefined });
  }
  if (silentForMs.value !== undefined) {
    return err("subscribe --silent-for watches one seat; name it instead of --group or --all");
  }
  const filter = parseSubscribeFilter(tokens);
  if (!filter.ok) {
    return filter;
  }
  return ok({ silentForMs: undefined, seatEvents: undefined, filter: filter.value });
}

export type SubscribeTarget =
  | { readonly kind: "seat"; readonly seat: string }
  | { readonly kind: "group"; readonly group: string; readonly filter?: SubscribeEventsFilter | undefined }
  | { readonly kind: "all"; readonly filter?: SubscribeEventsFilter | undefined }
  /** `--memory-below`: the host's available memory, which is no seat's. */
  | ({ readonly kind: "memory" } & MemoryLevels);

export interface SubscribeCommand {
  readonly name: "subscribe";
  readonly target: SubscribeTarget;
  readonly isUntilStdinCloses: boolean;
  /** `--silent-for`: the stream also says when the seat goes silent this long, and when it resumes. One seat only. */
  readonly silentForMs?: number | undefined;
  /** `--events` on one seat: narrows the seat's event stream at the daemon socket boundary. */
  readonly events?: readonly SeatSubscribeFilterEvent[] | undefined;
}

export function buildSubscribe(tokens: CommandTokens): Result<SubscribeCommand, string> {
  if (tokens.operands.length > 1) {
    return err("subscribe takes at most one seat");
  }
  const [seat] = tokens.operands;
  const group = tokens.values.get("--group");
  const isAll = tokens.switches.has("--all");
  const isUntilStdinCloses = tokens.switches.has("--until-stdin-closes");

  const memory = parseMemoryLevels(tokens);
  if (!memory.ok) {
    return memory;
  }

  const selected = [seat, group, memory.value].filter((named) => named !== undefined).length + Number(isAll);
  if (selected === 0) {
    return err("subscribe requires <seat>, --group <group>, --all, or --memory-below <size>");
  }
  if (selected > 1) {
    return err("subscribe takes only one of <seat>, --group, --all, or --memory-below");
  }
  if (memory.value !== undefined) {
    return ok({ name: "subscribe", target: { kind: "memory", ...memory.value }, isUntilStdinCloses });
  }
  const narrowing = narrowingOf(tokens, seat);
  if (!narrowing.ok) {
    return narrowing;
  }
  const { silentForMs, seatEvents, filter } = narrowing.value;
  const narrowed = { ...(filter !== undefined && { filter }) };
  if (isAll) {
    return ok({ name: "subscribe", target: { kind: "all", ...narrowed }, isUntilStdinCloses });
  }
  if (group !== undefined) {
    if (group.length === 0) {
      return err("subscribe --group requires a non-empty group");
    }
    return ok({ name: "subscribe", target: { kind: "group", group, ...narrowed }, isUntilStdinCloses });
  }
  return ok({
    name: "subscribe",
    target: { kind: "seat", seat: seat ?? "" },
    isUntilStdinCloses,
    ...(silentForMs !== undefined && { silentForMs }),
    ...(seatEvents !== undefined && { events: seatEvents }),
  });
}
