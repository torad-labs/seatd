import type { ClientFailure } from "@seatd/client/client-failure";
import type { ClientEvent } from "@seatd/client/seatd-client";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { SeatSilenceMessage } from "@seatd/protocol/messages.types";
import {
  type SubscribeEventsFilter,
  writeSubscribeEventsFilter,
} from "@seatd/protocol/subscribe-events-filter";
import type { SubscribeEventsArguments } from "@seatd/protocol/verb-subscribe-events";
import type { Output, OutWrite } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { type Printable, reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import { plainText, toned } from "../style/paint.policy.ts";
import type { Tone } from "../style/rich-line.types.ts";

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
    return JSON.stringify({ event: name, seat: event.seat });
  }
  let suffix = "";
  if (isSilence) {
    suffix = silenceText(event);
  }
  const tone = EVENT_TONES[name];
  if (tone === undefined) {
    return [name, " ", event.seat, suffix];
  }
  return [toned(tone, name), " ", event.seat, suffix];
}

function scopedGroupOf(event: ClientEvent): string | null {
  if ("group" in event) {
    return event.group ?? null;
  }
  return null;
}

function scopedPidOf(event: ClientEvent): number | null {
  if ("pid" in event) {
    return event.pid ?? null;
  }
  return null;
}

function scopedIoOf(event: ClientEvent): string | null {
  if ("io" in event && event.io !== undefined) {
    return event.io;
  }
  return null;
}

function scopedActivityOf(event: ClientEvent): string | null {
  if ("activity" in event && event.activity !== undefined) {
    return event.activity;
  }
  return null;
}

function scopedEventJson(event: ClientEvent, name: string): string {
  const base: Record<string, JsonValue> = {
    event: name,
    seat: event.seat,
    group: scopedGroupOf(event),
    pid: scopedPidOf(event),
    io: scopedIoOf(event),
    activity: scopedActivityOf(event),
  };
  if (event.kind === "exit") {
    base.exitCode = event.exitCode ?? null;
    base.signal = event.signal ?? null;
  }
  if ("seq" in event && event.seq !== undefined) {
    base.seq = event.seq;
  }
  if ("assessedActivity" in event && event.assessedActivity !== undefined) {
    base.assessedActivity = event.assessedActivity;
  }
  return JSON.stringify(base);
}

function scopedEventLine(event: ClientEvent, isJson: boolean): Printable {
  const name = eventNameOf(event);
  if (isJson) {
    return scopedEventJson(event, name);
  }
  const parts: string[] = [];
  const group = scopedGroupOf(event);
  if (group !== null) {
    parts.push(`group=${group}`);
  }
  if ("io" in event && event.io !== undefined) {
    parts.push(`io=${event.io}`);
  }
  if ("activity" in event && event.activity !== undefined) {
    parts.push(`activity=${event.activity}`);
  }
  if ("assessedActivity" in event && event.assessedActivity !== undefined) {
    parts.push(`assessed=${event.assessedActivity}`);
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

function printEventLine(output: Output, line: Printable): Promise<OutWrite> {
  if (typeof line !== "string" && output.writeOutLine !== undefined) {
    return output.writeOutLine(line);
  }
  const text = plainText([line].flat());
  if (output.writeOut === undefined) {
    output.out(text);
    return Promise.resolve("written");
  }
  return output.writeOut(text);
}

function streamEndFailure(label: string, failure: ClientFailure | undefined): CliFailure {
  if (failure === undefined) {
    return {
      exitCode: EXIT_CODE.refused,
      error: "UNREACHABLE",
      reason: `the events of ${label} stopped: the connection ended`,
    };
  }
  const ended = failureOf(failure);
  return { ...ended, reason: `the events of ${label} stopped: ${ended.reason}` };
}

type PrintingEnd = "readerGone" | "eventsStopped";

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

function endingOf(
  command: CommandOf<"subscribe">,
  context: CommandContext,
  isScoped: boolean,
): Promise<PrintingEnd | "callerGone"> {
  const printing = printEvents(context, isScoped);
  if (!command.isUntilStdinCloses) {
    return printing;
  }
  return Promise.race([printing, context.environment.readStdin().then((): "callerGone" => "callerGone")]);
}

function scopedRequestOf(
  target: Exclude<CommandOf<"subscribe">["target"], { readonly kind: "seat" }>,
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

export async function subscribeCommand(
  command: CommandOf<"subscribe">,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  if (command.target.kind === "seat") {
    let options: { readonly silentForMs: number } | undefined;
    if (command.silentForMs !== undefined) {
      options = { silentForMs: command.silentForMs };
    }
    const accepted = await client.subscribe(command.target.seat, options);
    if (!accepted.ok) {
      return reportFailure(report, { failure: failureOf(accepted.error) });
    }
    const { seat } = accepted.value;
    reportSuccess(report, viewOf({ wire: { seat, subscribed: true }, out: [`subscribed to ${seat}`] }));
    const ending = await endingOf(command, context, false);
    if (ending === "eventsStopped") {
      return reportFailure(report, { failure: streamEndFailure(seat, client.failure) });
    }
    return EXIT_CODE.ok;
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
  const ending = await endingOf(command, context, true);
  if (ending === "eventsStopped") {
    return reportFailure(report, { failure: streamEndFailure(label, client.failure) });
  }
  return EXIT_CODE.ok;
}
