import type { ClientFailure } from "@seatd/client/client-failure";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import {
  MEMORY_WAIT_CAPABILITY,
  MEMORY_WAIT_VERB,
  type MemoryLevel,
  type MemoryWaitResult,
  writeMemoryWait,
} from "@seatd/protocol/verb-memory-wait";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { type Printable, reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import type { MemoryLevels } from "../cli/subscribe-memory.policy.ts";
import { toned } from "../style/paint.policy.ts";
import { sizeText, sizeTextAtMost } from "../views/size-text.policy.ts";
import { endedBy, type PrintingEnd, printEventLine, streamEndFailure } from "./event-stream.service.ts";

/*
 * `seatd subscribe --memory-below`: one line when the host's available memory drops below the low level, and one when
 * it is back at the recovery level. The daemon holds this caller until the level it asks for is met (`waitMemory`), so
 * nothing here polls; after each crossing this asks for the other level, which is what makes each crossing one line.
 */

/** The longest one round asks the daemon to hold it, well inside the connection's reply timeout. */
const ROUND_MS = 60_000;

const LABEL = "host memory";

/** Which crossing comes next: memory going low, or, once it has been told low, recovering. */
type Crossing = "memory-low" | "memory-recovered";

const NEXT_CROSSING: Readonly<Record<Crossing, Crossing>> = {
  "memory-low": "memory-recovered",
  "memory-recovered": "memory-low",
};

function levelOf(awaited: Crossing, levels: MemoryLevels): MemoryLevel {
  if (awaited === "memory-low") {
    return { side: "below", bytes: levels.belowBytes };
  }
  return { side: "atLeast", bytes: levels.recoveredBytes };
}

function askMemory(
  context: CommandContext,
  asked: { readonly level: MemoryLevel; readonly timeoutMs: number },
): Promise<Result<MemoryWaitResult, ClientFailure>> {
  return context.client.call("waitMemory", {
    args: writeMemoryWait(asked),
    read: MEMORY_WAIT_VERB.readResult,
  });
}

/** The figures every line carries: what is available now of how much, and the two levels it is judged by. */
function figuresOf(reading: MemoryWaitResult, levels: MemoryLevels): JsonObject {
  return {
    availableBytes: reading.availableBytes,
    totalBytes: reading.totalBytes ?? null,
    belowBytes: levels.belowBytes,
    recoveredBytes: levels.recoveredBytes,
  };
}

function eventLine(
  crossed: Crossing,
  told: { readonly reading: MemoryWaitResult; readonly levels: MemoryLevels; readonly isJson: boolean },
): Printable {
  const { reading, levels, isJson } = told;
  if (isJson) {
    return JSON.stringify({ event: crossed, ...figuresOf(reading, levels) });
  }
  const { availableBytes } = reading;
  // Each size is rounded to the side that never makes the line deny the crossing it tells of.
  if (crossed === "memory-low") {
    const figures = ` available=${sizeTextAtMost(availableBytes)} below=${sizeText(levels.belowBytes)}`;
    return [toned("warn", crossed), figures];
  }
  const figures = ` available=${sizeText(availableBytes)} recovered=${sizeText(levels.recoveredBytes)}`;
  return [toned("good", crossed), figures];
}

/** A watch under way: its levels, and the crossing it waits for, which each line printed turns over. */
interface MemoryWatch {
  readonly levels: MemoryLevels;
  awaited: Crossing;
}

/**
 * The daemon's answers one after another, each to the crossing the watch waits for as it is asked: the first look when
 * memory was low already, then a round at a time.
 */
function* answersOf(
  context: CommandContext,
  asked: { readonly watch: MemoryWatch; readonly first: MemoryWaitResult },
): Generator<Promise<Result<MemoryWaitResult, ClientFailure>>, void, void> {
  const { watch, first } = asked;
  if (first.isMet) {
    yield Promise.resolve(ok(first));
  }
  for (;;) {
    yield askMemory(context, { level: levelOf(watch.awaited, watch.levels), timeoutMs: ROUND_MS });
  }
}

/** Prints each crossing as it comes, until standard output closes or the daemon stops answering. */
async function printCrossings(
  context: CommandContext,
  first: MemoryWaitResult,
  options: { readonly levels: MemoryLevels },
): Promise<PrintingEnd | CliFailure> {
  const { report } = context;
  const { levels } = options;
  const watch: MemoryWatch = { levels, awaited: "memory-low" };
  for await (const answered of answersOf(context, { watch, first })) {
    if (!answered.ok) {
      return streamEndFailure(LABEL, answered.error);
    }
    const reading = answered.value;
    if (reading.isMet) {
      const line = eventLine(watch.awaited, { reading, levels, isJson: report.isJson });
      if ((await printEventLine(report.output, line)) === "closed") {
        return "readerGone";
      }
      watch.awaited = NEXT_CROSSING[watch.awaited];
    } else if (!reading.hasWaited) {
      // A daemon that answers unmet at once would be asked again without end.
      return { exitCode: EXIT_CODE.refused, error: "PROTOCOL", reason: "the daemon did not hold waitMemory" };
    }
  }
  return "eventsStopped";
}

/** Why the watch cannot start, or undefined when it can: a recovery level the host's memory never reaches. */
function unreachableLevel(first: MemoryWaitResult, levels: MemoryLevels): CliFailure | undefined {
  if (first.totalBytes === undefined || levels.recoveredBytes <= first.totalBytes) {
    return undefined;
  }
  return {
    exitCode: EXIT_CODE.refused,
    error: "MALFORMED",
    reason: `memory would never count as recovered: this host has ${sizeText(first.totalBytes)} in all, less than the recovery level, ${sizeText(levels.recoveredBytes)}; give a lower --memory-below or --memory-recovered`,
  };
}

export async function subscribeMemory(
  levels: MemoryLevels,
  options: { readonly context: CommandContext; readonly isUntilStdinCloses: boolean },
): Promise<number> {
  const { context } = options;
  const { client, report } = context;
  if (!client.hasCapability(MEMORY_WAIT_CAPABILITY)) {
    return reportFailure(report, {
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "BACKEND_DENIED",
        reason: `daemon does not offer ${MEMORY_WAIT_CAPABILITY}`,
      },
    });
  }
  const first = await askMemory(context, { level: levelOf("memory-low", levels), timeoutMs: 0 });
  if (!first.ok) {
    return reportFailure(report, { failure: failureOf(first.error) });
  }
  const unreachable = unreachableLevel(first.value, levels);
  if (unreachable !== undefined) {
    return reportFailure(report, { failure: unreachable });
  }
  const low = sizeText(levels.belowBytes);
  const recovered = sizeText(levels.recoveredBytes);
  const available = sizeTextAtMost(first.value.availableBytes);
  reportSuccess(
    report,
    viewOf({
      wire: { subscribed: true, scope: "memory", ...figuresOf(first.value, levels) },
      out: [
        `subscribed to ${LABEL} (low below ${low}, recovered at ${recovered}; ${available} available now)`,
      ],
    }),
  );
  const ending = await endedBy(printCrossings(context, first.value, { levels }), options);
  if (typeof ending !== "string") {
    return reportFailure(report, { failure: ending });
  }
  return EXIT_CODE.ok;
}
