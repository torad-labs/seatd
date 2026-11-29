import type { ClientFailure } from "@seatd/client/client-failure";
import type { ClientEvent } from "@seatd/client/seatd-client";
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
  output: "accent",
  "screen-hash-change": "name",
  exit: "bad",
  diverged: "warn",
};

/**
 * One event as one line. A subscriber's event names what happened to the seat and carries none of its
 * text (09-wire-protocol.md), so the line is the name and the seat and nothing else: under `--json` the
 * wire's object, and otherwise the name in its kind's tone, then the seat.
 */
function eventLine(event: ClientEvent, isJson: boolean): Printable {
  const name = eventNameOf(event);
  if (isJson) {
    return JSON.stringify({ event: name, seat: event.seat });
  }
  const tone = EVENT_TONES[name];
  if (tone === undefined) {
    return [name, " ", event.seat];
  }
  return [toned(tone, name), " ", event.seat];
}

/** Prints one event's line now and says whether anybody still reads them. A sink that cannot wait just prints it. */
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

/** Why the events stopped: what ended the connection, said so a reader knows the seat may well run on. */
function streamEndFailure(seat: string, failure: ClientFailure | undefined): CliFailure {
  if (failure === undefined) {
    return {
      exitCode: EXIT_CODE.refused,
      error: "UNREACHABLE",
      reason: `the events of ${seat} stopped: the connection ended`,
    };
  }
  const ended = failureOf(failure);
  return { ...ended, reason: `the events of ${seat} stopped: ${ended.reason}` };
}

/** How the printing of a seat's events ended: nobody reads them any more, or the connection ended. */
type PrintingEnd = "readerGone" | "eventsStopped";

/** Prints one line for each event as it comes, until nobody reads them or the connection ends. */
async function printEvents(context: CommandContext): Promise<PrintingEnd> {
  const { client, report } = context;
  for await (const event of client.events()) {
    const written = await printEventLine(report.output, eventLine(event, report.isJson));
    if (written === "closed") {
      return "readerGone";
    }
  }
  return "eventsStopped";
}

/**
 * How the command ends. With `--until-stdin-closes` it also ends once standard input has been read to its
 * end, whatever was written there. A caller hands the command a pipe and holds the other end: the pipe ends
 * when the caller closes it or dies, however it dies, and the command goes with it. Without the flag
 * standard input is never read, since a caller whose standard input is `/dev/null` would end at once.
 */
function endingOf(
  command: CommandOf<"subscribe">,
  context: CommandContext,
): Promise<PrintingEnd | "callerGone"> {
  const printing = printEvents(context);
  if (!command.isUntilStdinCloses) {
    return printing;
  }
  return Promise.race([printing, context.environment.readStdin().then((): "callerGone" => "callerGone")]);
}

/**
 * `subscribe`: asks the daemon for the seat's events, prints the acknowledgement, then prints one line for
 * each event as it comes, for as long as the connection lasts. It is the one command that does not end by
 * itself: whoever started it stops it. It ends by itself in three cases. When nobody reads its output any
 * more it returns 0, which it learns from the write of the next event, since a closed pipe says nothing
 * until it is written to. When its caller asked for it with `--until-stdin-closes` and standard input
 * ends, it returns 0 at once, with no event needed. When the connection ends, as a daemon restart ends it,
 * it reports that as any command reports an unreachable daemon, and the caller subscribes again.
 */
export async function subscribeCommand(
  command: CommandOf<"subscribe">,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  const accepted = await client.subscribe(command.seat);
  if (!accepted.ok) {
    return reportFailure(report, { failure: failureOf(accepted.error) });
  }
  const { seat } = accepted.value;
  reportSuccess(report, viewOf({ wire: { seat, subscribed: true }, out: [`subscribed to ${seat}`] }));
  const ending = await endingOf(command, context);
  if (ending === "eventsStopped") {
    return reportFailure(report, { failure: streamEndFailure(seat, client.failure) });
  }
  return EXIT_CODE.ok;
}
