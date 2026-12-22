import { isJsonObjectValue } from "./field-readers.ts";
import { count, only } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseWaitTimeout, WAIT_TIMEOUT_ARGUMENT } from "./waits.ts";

/*
 * `processEvents`: the processes below one of the caller's own, told of as the host tells the daemon. One listener in
 * the daemon hears the whole machine, so that every launcher need not. A waiting verb: it answers when there is
 * something to say.
 */

const PROCESS_EVENTS_CAPABILITY = "process-events-v1";
const PROCESS_EVENTS_VERB = "processEvents";

type ProcessEventsRequest = Readonly<{
  /** The pid whose descendants are asked for. */
  root: number;
  /** The watch an earlier answer named, and its `next`. Without them, a new watch begins. */
  watch?: string;
  after?: number;
}>;

type ToldProcess = Readonly<
  { pid: number; at: number } & (
    | { kind: "started"; parent: number; command: string | null; workDir: string | null }
    | { kind: "replaced"; command: string | null; workDir: string | null }
    | { kind: "exited"; code: number | null; signal: number | null }
  )
>;

type ProcessEventsReply = Readonly<{
  /**
   * The watch these are from. One that is not the one asked for is new, since the daemon restarted or the caller fell
   * too far behind: its first events are every process there now, and one the caller knew that is not there is gone.
   */
  watch: string;
  /** How many of the watch's first events say what was there when it began. They may take several answers. */
  there: number;
  next: number;
  /** `none`: this host tells the daemon nothing, and the caller must look for itself. */
  coverage: "complete" | "partial" | "none";
  events: readonly ToldProcess[];
}>;

function isPid(value: JsonValue | undefined): value is number {
  return count(value) && value > 0;
}

function isRequest(args: JsonObject): args is JsonObject & ProcessEventsRequest {
  return (
    only(args, ["root", "watch", "after", WAIT_TIMEOUT_ARGUMENT]) &&
    isPid(args.root) &&
    ((args.watch === undefined && args.after === undefined) ||
      (typeof args.watch === "string" && count(args.after)))
  );
}

function parseProcessEvents(args: JsonObject | undefined): ParseResult<ProcessEventsRequest> {
  if (args === undefined || !isRequest(args)) {
    return malformed("invalid process events request: give root, and watch with after to go on");
  }
  const timeout = parseWaitTimeout(args);
  if (!timeout.ok) {
    return timeout;
  }
  return ok(args);
}

function isTextOrNull(value: JsonValue | undefined): boolean {
  return value === null || typeof value === "string";
}

function isCountOrNull(value: JsonValue | undefined): boolean {
  return value === null || count(value);
}

function isTold(value: JsonValue): boolean {
  if (!(isJsonObjectValue(value) && isPid(value.pid) && count(value.at))) {
    return false;
  }
  if (value.kind === "exited") {
    return isCountOrNull(value.code) && isCountOrNull(value.signal);
  }
  const isDescribed = isTextOrNull(value.command) && isTextOrNull(value.workDir);
  return isDescribed && (value.kind === "replaced" || (value.kind === "started" && count(value.parent)));
}

const COVERAGES: readonly unknown[] = ["complete", "partial", "none"];

function isReply(value: JsonObject): value is JsonObject & ProcessEventsReply {
  return (
    typeof value.watch === "string" &&
    count(value.next) &&
    count(value.there) &&
    COVERAGES.includes(value.coverage) &&
    Array.isArray(value.events) &&
    value.events.every(isTold)
  );
}

function readProcessEventsReply(value: JsonValue): ParseResult<ProcessEventsReply> {
  if (isJsonObjectValue(value) && isReply(value)) {
    return ok(value);
  }
  return malformed("invalid process events reply");
}

export type { ProcessEventsReply, ProcessEventsRequest, ToldProcess };
export { PROCESS_EVENTS_CAPABILITY, PROCESS_EVENTS_VERB, parseProcessEvents, readProcessEventsReply };
