import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SeatUsageArguments } from "@seatd/protocol/verb-seat-usage";
import { invalidSeatNameFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatUsageFailure, SeatUsageReading, SeatUsageService } from "./seat-usage.service.ts";

/** What the usage verb takes from the root: the usage service. */
interface UsageVerbPorts {
  readonly usage: SeatUsageService;
}

/** A seat's figures, its caps null where its scope holds none, or the reason in their place. */
function readingJson(reading: SeatUsageReading): JsonObject {
  if ("reason" in reading) {
    return { seat: reading.seat, reason: reading.reason };
  }
  const { use } = reading;
  return {
    seat: reading.seat,
    scope: reading.scope,
    memoryBytes: use.memoryBytes,
    cpuUsec: use.cpuUsec,
    cpuUserUsec: use.cpuUserUsec,
    cpuSystemUsec: use.cpuSystemUsec,
    tasks: use.tasks,
    memoryHigh: use.memoryHigh ?? null,
    memoryMax: use.memoryMax ?? null,
  };
}

/** A named seat refused, in the words every verb that names a seat uses. */
function usageRefusal(failure: SeatUsageFailure): WireFailure {
  if (failure.kind === "unknownSeat") {
    return seatUnknownFailure(failure.seat);
  }
  return invalidSeatNameFailure(failure.name);
}

async function runSeatUsage(
  context: VerbContext<UsageVerbPorts>,
  args: SeatUsageArguments,
): Promise<VerbReply> {
  const readings = await context.features.usage.usageOf(args.seats);
  if (!readings.ok) {
    return { kind: "refused", failure: usageRefusal(readings.error) };
  }
  const seats = readings.value.map(readingJson);
  // Only a host whose use is summed says so, so a Linux daemon's reply is the one it always was.
  if (context.features.usage.accounting === "summed") {
    return { kind: "reply", result: { seats, accounting: "summed" } };
  }
  return { kind: "reply", result: { seats } };
}

export interface UsageVerbs {
  readonly seatUsage: VerbHandler<SeatUsageArguments, VerbReply>;
}

/** `seatUsage` (28-seat-groups.md): it reads, and never starts, stops or caps a seat. */
export function usageVerbs(features: UsageVerbPorts): UsageVerbs {
  return { seatUsage: handlerOf(features, { run: runSeatUsage }) };
}
