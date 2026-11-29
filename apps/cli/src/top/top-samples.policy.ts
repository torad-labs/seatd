import { isSeatUsageGap, type SeatScopeUsage, type SeatUsageResult } from "@seatd/protocol/verb-seat-usage";

/*
 * What `seatd top` keeps of the readings it makes, one each refresh: each seat's last CPU time, which the next
 * reading turns into a percent of one CPU, and the figures its sparklines are drawn from, oldest first, the most a
 * line can show kept.
 */

const USEC_PER_MS = 1000;
const PERCENT = 100;

/** A seat's CPU time, in microseconds, as read at `at`, in epoch milliseconds. */
interface CpuReading {
  readonly at: number;
  readonly cpuUsec: number;
}

interface TopSamples {
  readonly readings: ReadonlyMap<string, CpuReading>;
  /** Each seat's CPU use, in percent of one CPU, between each two readings. */
  readonly cpu: ReadonlyMap<string, readonly number[]>;
  /** The CPU use of every seat together, in percent of one CPU. */
  readonly totalCpu: readonly number[];
  /** The memory every seat uses together, in bytes. */
  readonly totalMemory: readonly number[];
}

const NO_SAMPLES: TopSamples = { readings: new Map(), cpu: new Map(), totalCpu: [], totalMemory: [] };

function kept(
  figures: readonly number[],
  input: { readonly next: number; readonly most: number },
): readonly number[] {
  return [...figures, input.next].slice(-input.most);
}

/** The seat's CPU use between its last reading and this one, or undefined with no last reading to measure from. */
function cpuPercent(last: CpuReading | undefined, now: CpuReading): number | undefined {
  if (last === undefined || now.at <= last.at) {
    return undefined;
  }
  return (Math.max(0, now.cpuUsec - last.cpuUsec) / ((now.at - last.at) * USEC_PER_MS)) * PERCENT;
}

/**
 * The samples after a reading of every seat's usage made at `at`. A daemon that answered no usage adds nothing, so
 * its columns and sparklines stay empty; a seat no longer read is forgotten.
 */
function sampled(
  samples: TopSamples,
  input: { readonly at: number; readonly usage: SeatUsageResult | undefined; readonly most: number },
): TopSamples {
  const { at, usage, most } = input;
  if (usage === undefined) {
    return samples;
  }
  const read = usage.seats.filter((seat): seat is SeatScopeUsage => !isSeatUsageGap(seat));
  const readings = new Map<string, CpuReading>();
  const cpu = new Map<string, readonly number[]>();
  const percents: number[] = [];
  for (const seat of read) {
    const now = { at, cpuUsec: seat.cpuUsec };
    readings.set(seat.seat, now);
    const percent = cpuPercent(samples.readings.get(seat.seat), now);
    const before = samples.cpu.get(seat.seat) ?? [];
    if (percent === undefined) {
      cpu.set(seat.seat, before);
    } else {
      percents.push(percent);
      cpu.set(seat.seat, kept(before, { next: percent, most }));
    }
  }
  let { totalCpu, totalMemory } = samples;
  if (percents.length > 0) {
    totalCpu = kept(totalCpu, { next: percents.reduce((sum, percent) => sum + percent, 0), most });
  }
  if (read.length > 0) {
    totalMemory = kept(totalMemory, { next: read.reduce((sum, seat) => sum + seat.memoryBytes, 0), most });
  }
  return { readings, cpu, totalCpu, totalMemory };
}

export type { TopSamples };
export { NO_SAMPLES, sampled };
