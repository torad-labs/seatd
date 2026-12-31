import type { ClientEvent } from "@seatd/client/seatd-client";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ScopedEventFields, SeatSilenceMessage } from "@seatd/protocol/messages.types";
import {
  type SubscribeEventsFilter,
  writeSubscribeEventsFilter,
} from "@seatd/protocol/subscribe-events-filter";
import type { SubscribeEventsArguments } from "@seatd/protocol/verb-subscribe-events";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { type Printable, reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import { toned } from "../style/paint.policy.ts";
import type { Tone } from "../style/rich-line.types.ts";
import { endedBy, type PrintingEnd, printEventLine, streamEndFailure } from "./event-stream.service.ts";
import { subscribeMemory } from "./subscribe-memory.handler.ts";

/** The event's name as the wire spells it: a kind this build knows, or the name a newer daemon gave it. */
function eventNameOf(event: ClientEvent): string {
  if (event.kind === "unrecognized") {
    return event.eventName;
  }
  return event.kind;
}

/** The tone each kind of event is drawn in on a terminal. A kind this build does not know is drawn plain. */
const EVENT_TONES: Readonly<Record<string, Tone>> = {
  spawned: "good",
  activity: "name",
  output: "accent",
  "screen-hash-change": "name",
  exit: "bad",
  diverged: "warn",
  silent: "warn",
  resumed: "good",
};

const MS_PER_SECOND = 1000;

/** What a `silent` or `resumed` line adds: how long the seat was quiet, and what its processes were doing. */
function silenceJson(event: SeatSilenceMessage): Record<string, JsonValue> {
  const fields: Record<string, JsonValue> = {
    silentForMs: event.silentForMs,
    lastOutputAt: event.lastOutputAt,
  };
  if (event.kind === "silent") {
    fields.processCount = event.processCount ?? null;
    fields.cpuDeltaTicks = event.cpuDeltaTicks ?? null;
  }
  return fields;
}

function silenceText(event: SeatSilenceMessage): string {
  const parts = [`for=${Math.round(event.silentForMs / MS_PER_SECOND)}s`];
  if (event.processCount !== undefined && event.processCount !== null) {
    parts.push(`processes=${event.processCount}`);
  }
  if (event.cpuDeltaTicks !== undefined && event.cpuDeltaTicks !== null) {
    parts.push(`cpuTicks=${event.cpuDeltaTicks}`);
  }
  return ` ${parts.join(" ")}`;
}

function seatEventLine(event: ClientEvent, isJson: boolean): Printable {
  const name = eventNameOf(event);
  const isSilence = event.kind === "silent" || event.kind === "resumed";
  if (isJson) {
    if (isSilence) {
      return JSON.stringify({ event: name, seat: event.seat, ...silenceJson(event) });
    }
    return JSON.stringify({
      event: name,
      seat: event.seat,
      ...(event.kind === "activity" && event.activity !== undefined && { activity: event.activity }),
    });
  }
  let suffix = "";
  if (isSilence) {
    suffix = silenceText(event);
  } else if (event.kind === "activity" && event.activity !== undefined) {
    suffix = ` activity=${event.activity}`;
  }
  const tone = EVENT_TONES[name];
  if (tone === undefined) {
    return [name, " ", event.seat, suffix];
  }
  return [toned(tone, name), " ", event.seat, suffix];
}

type ScopedEvent = ScopedEventFields & { readonly kind: string; readonly seat: string };

function scopedEventJson(event: ClientEvent, name: string): string {
  const { group, pid, io, activity, seq, assessedActivity }: ScopedEvent = event;
  const base: Record<string, JsonValue> = {
    event: name,
    seat: event.seat,
    group: group ?? null,
    pid: pid ?? null,
    io: io ?? null,
    activity: activity ?? null,
  };
  if (event.kind === "exit") {
    base.exitCode = event.exitCode ?? null;
    base.signal = event.signal ?? null;
  }
  if (seq !== undefined) {
    base.seq = seq;
  }
  if (assessedActivity !== undefined) {
    base.assessedActivity = assessedActivity;
  }
  return JSON.stringify(base);
}

function scopedEventLine(event: ClientEvent, isJson: boolean): Printable {
  const name = eventNameOf(event);
  if (isJson) {
    return scopedEventJson(event, name);
  }
  const parts: string[] = [];
  const { group, io, activity, assessedActivity }: ScopedEvent = event;
  if (group !== undefined && group !== null) {
    parts.push(`group=${group}`);
  }
  if (io !== undefined) {
    parts.push(`io=${io}`);
  }
  if (activity !== undefined) {
    parts.push(`activity=${activity}`);
  }
  if (assessedActivity !== undefined) {
    parts.push(`assessed=${assessedActivity}`);
  }
  if (event.kind === "exit") {
    if (event.exitCode !== undefined) {
      parts.push(`exit=${event.exitCode}`);
    }
    if (event.signal !== undefined) {
      parts.push(`signal=${event.signal}`);
    }
  }
  let suffix = "";
  if (parts.length > 0) {
    suffix = ` ${parts.join(" ")}`;
  }
  const tone = EVENT_TONES[name];
  if (tone === undefined) {
    return [name, " ", event.seat, suffix];
  }
  return [toned(tone, name), " ", event.seat, suffix];
}

async function printEvents(context: CommandContext, isScoped: boolean): Promise<PrintingEnd> {
  const { client, report } = context;
  for await (const event of client.events()) {
    let line: Printable;
    if (isScoped) {
      line = scopedEventLine(event, report.isJson);
    } else {
      line = seatEventLine(event, report.isJson);
    }
    const written = await printEventLine(report.output, line);
    if (written === "closed") {
      return "readerGone";
    }
  }
  return "eventsStopped";
}

function scopedRequestOf(
  target: Extract<CommandOf<"subscribe">["target"], { readonly kind: "group" | "all" }>,
): SubscribeEventsArguments {
  const narrowed = { ...(target.filter !== undefined && { filter: target.filter }) };
  if (target.kind === "group") {
    return { scope: "group", group: target.group, ...narrowed };
  }
  return { scope: "all", ...narrowed };
}

/** What the daemon said it narrows the stream to, as the line after `subscribed to` names it. */
function filterLabelOf(filter: SubscribeEventsFilter | undefined): string {
  const parts: string[] = [];
  if (filter?.kinds !== undefined) {
    parts.push(`events ${filter.kinds.join(",")}`);
  }
  if (filter?.requester !== undefined) {
    parts.push(`requester ${filter.requester}`);
  }
  if (filter?.assessed === true) {
    parts.push("assessed");
  }
  if (parts.length === 0) {
    return "";
  }
  return ` (${parts.join("; ")})`;
}

async function subscribeSeatStream(
  command: CommandOf<"subscribe">,
  seatName: string,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  let options: { readonly silentForMs?: number; readonly events?: readonly string[] } | undefined;
  if (command.silentForMs !== undefined || command.events !== undefined) {
    options = {
      ...(command.silentForMs !== undefined && { silentForMs: command.silentForMs }),
      ...(command.events !== undefined && { events: command.events }),
    };
  }
  const accepted = await client.subscribe(seatName, options);
  if (!accepted.ok) {
    return reportFailure(report, { failure: failureOf(accepted.error) });
  }
  const { seat, events } = accepted.value;
  let labelSuffix = "";
  if (events !== undefined) {
    labelSuffix = ` (events ${events.join(",")})`;
  }
  reportSuccess(
    report,
    viewOf({
      wire: { seat, subscribed: true, ...(events !== undefined && { events: [...events] }) },
      out: [`subscribed to ${seat}${labelSuffix}`],
    }),
  );
  const ending = await endedBy(printEvents(context, false), {
    context,
    isUntilStdinCloses: command.isUntilStdinCloses,
  });
  if (ending === "eventsStopped") {
    return reportFailure(report, { failure: streamEndFailure(seat, client.failure) });
  }
  return EXIT_CODE.ok;
}

export async function subscribeCommand(
  command: CommandOf<"subscribe">,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  if (command.target.kind === "memory") {
    return await subscribeMemory(command.target, { context, isUntilStdinCloses: command.isUntilStdinCloses });
  }
  if (command.target.kind === "seat") {
    return await subscribeSeatStream(command, command.target.seat, context);
  }

  const accepted = await client.subscribeEvents(scopedRequestOf(command.target));
  if (!accepted.ok) {
    return reportFailure(report, { failure: failureOf(accepted.error) });
  }
  const ack = accepted.value;
  let label = "all seats";
  let wire: JsonObject = { subscribed: true, scope: "all" };
  if (ack.scope === "group") {
    label = `group ${ack.group}`;
    wire = { subscribed: true, scope: "group", group: ack.group };
  }
  wire = { ...wire, ...writeSubscribeEventsFilter(ack.filter) };
  reportSuccess(report, viewOf({ wire, out: [`subscribed to ${label}${filterLabelOf(ack.filter)}`] }));
  const ending = await endedBy(printEvents(context, true), {
    context,
    isUntilStdinCloses: command.isUntilStdinCloses,
  });
  if (ending === "eventsStopped") {
    return reportFailure(report, { failure: streamEndFailure(label, client.failure) });
  }
  return EXIT_CODE.ok;
}
