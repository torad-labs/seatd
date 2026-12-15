import type { FleetSeat } from "@seatd/protocol/fleet";
import type { SeatSummary } from "#features/seats/seat.service.ts";
import type { SeatRecord } from "#features/seats/seat.types.ts";
import type { StatusReading, StatusReadingsPort } from "#features/status/status-readings.port.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createFleetFeed } from "./fleet-feed.service.ts";
import { createInterventions } from "./fleet-interventions.service.ts";
import {
  type Charge,
  isOlderSample,
  type Meter,
  type MeterOptions,
  meterChange,
  updateTurn,
} from "./fleet-turn.service.ts";

interface Presence {
  readonly id: string;
  readonly pid: number | undefined;
  readonly phase: string;
  readonly isReplacement: boolean;
  readonly exitedAt?: number;
  activity?: StatusReading;
  meter?: Meter;
  turn?: Meter;
  meterAt?: number;
  charge?: Charge | undefined;
}

interface FleetObserver extends StatusReadingsPort {
  readonly feed: ReturnType<typeof createFleetFeed>;
  readonly interventions: ReturnType<typeof createInterventions>;
  record(seat: SeatName, record: SeatRecord | undefined): void;
  renamed(seat: SeatName): void;
  describe(row: SeatSummary): FleetSeat;
  meter(seat: SeatName, options: MeterOptions): void;
  matches(seat: SeatName, pid: number): boolean;
}

// A pipe reports the cumulative wait as of the sample. Between reports, advance
// one clock for all open prompts. Only the pipe's actual totals enter the ledger.
function waitOf(presence: Presence | undefined, now: () => number): number | null {
  const meter = presence?.meter;
  if (meter?.humanWaitMs === undefined) {
    return null;
  }
  if (meter.questions === 0 && (meter.approvals ?? 0) === 0) {
    return meter.humanWaitMs;
  }
  const at = presence?.exitedAt ?? now();
  const elapsed = Math.max(0, at - (presence?.meterAt ?? at));
  return Math.min(Number.MAX_SAFE_INTEGER, meter.humanWaitMs + elapsed);
}

function phaseOf(row: SeatSummary, presence: Presence | undefined): FleetSeat["process"] {
  if (row.hasExited) {
    return "exited";
  }
  if (presence?.phase === "killing") {
    return "stopping";
  }
  if (row.pid === undefined || row.id === undefined) {
    return "starting";
  }
  return "running";
}

function exitTime(presence: Presence | undefined): number | null {
  const reading = presence?.activity;
  if (reading?.state === "dead") {
    return Math.max(presence?.exitedAt ?? 0, reading.at);
  }
  return presence?.exitedAt ?? null;
}

function observationOf(row: SeatSummary, presence: Presence | undefined, now: () => number): FleetSeat {
  const reading = presence?.activity;
  const meter = presence?.meter;
  const process = phaseOf(row, presence);
  const result = {
    id: row.id ?? row.seat,
    seat: row.name,
    process,
    isPipe: row.isPipe,
    ...(row.hostSession !== undefined && process === "running" && { hostSession: row.hostSession }),
    isMetered: meter?.isMetered ?? false,
    tokens: meter?.tokens ?? null,
    costUsd: meter?.costUsd ?? null,
    contextTokens: meter?.contextTokens ?? null,
    humanWaitMs: waitOf(presence, now),
  };
  if (row.hasExited) {
    const observedAt = exitTime(presence);
    return {
      ...result,
      activity: "dead",
      source: "process",
      observedAt,
      questions: null,
      approvals: null,
    };
  }
  if (process === "stopping") {
    return {
      ...result,
      activity: "unknown",
      source: "process",
      observedAt: null,
      questions: null,
      approvals: null,
      uncertainty: "Stop requested; exit not confirmed.",
    };
  }
  let uncertainty = reading?.uncertainty;
  if (reading === undefined) {
    uncertainty = "No activity reading yet.";
  }
  return {
    ...result,
    activity: reading?.state ?? "unknown",
    source: reading?.source ?? "none",
    ...(uncertainty !== undefined && { uncertainty }),
    observedAt: reading?.at ?? null,
    questions: meter?.questions ?? null,
    approvals: meter?.approvals ?? null,
  };
}

type PromptListener = (seat: SeatName, counts: { approvals: number; questions: number }) => void;

interface Recording {
  readonly onPrompts: PromptListener | undefined;
  readonly feed: FleetObserver["feed"];
  readonly interventions: FleetObserver["interventions"];
  readonly entries: Map<SeatName, Presence>;
  now(): number;
}

function meterRecorder({ feed, interventions, entries, now, onPrompts }: Recording): FleetObserver["meter"] {
  return function meter(seat: SeatName, options: MeterOptions): void {
    const { input } = options;
    const current = entries.get(seat);
    if (current === undefined) {
      return;
    }
    const prior = current.meter;
    if (prior !== undefined && isOlderSample(input, prior)) {
      return;
    }
    const at = now();
    current.meter = input;
    current.meterAt = at;
    onPrompts?.(seat, { questions: input.questions, approvals: input.approvals ?? 0 });
    const kind = meterChange(prior, input);
    if (kind !== undefined) {
      feed.note({ kind, id: current.id, at });
    }
    // Publish live decisions before any ledger access. Only successful accounting
    // advances the turn baseline, independent of what the operator can already see.
    const isPriorManaged = current.charge !== undefined;
    let isCurrentManaged = false;
    try {
      const hasUsage = updateTurn(current, options);
      isCurrentManaged = current.charge !== undefined;
      if (hasUsage && kind === undefined) {
        feed.note({ kind: "usage", id: current.id, at });
      }
    } finally {
      interventions.observe({
        seat,
        id: current.id,
        at,
        prior,
        current: input,
        isPriorManaged,
        isCurrentManaged,
      });
    }
  };
}

function stopped(old: Presence, record: SeatRecord | undefined): boolean {
  return record?.state.kind !== "live" || old.pid !== record.pid || episodeName(record) !== old.id;
}

function episodeName(record: SeatRecord): string {
  if (record.episode === undefined) {
    return record.seat;
  }
  return formatSeatId(record.episode);
}

function sameProcess(old: Presence | undefined, id: string, pid: number | undefined): Presence | undefined {
  if (old?.id === id && old.pid === pid) {
    return old;
  }
  return undefined;
}

function registryRecorder(recording: Recording): FleetObserver["record"] {
  const { feed, interventions, entries, now, onPrompts } = recording;
  return function recordChange(seat: SeatName, record: SeatRecord | undefined): void {
    const old = entries.get(seat);
    const at = now();
    if (record === undefined) {
      entries.delete(seat);
      feed.note({ kind: "removed", id: old?.id ?? seat, at });
    } else {
      const id = episodeName(record);
      const phase = record.state.kind;
      const previous = sameProcess(old, id, record.pid);
      if (previous?.phase === phase) {
        return;
      }
      entries.set(seat, {
        // A leader switch starts a fresh process inside the same episode, even after adoption.
        isReplacement: old?.pid !== undefined && old.id === id && old.pid !== record.pid,
        ...previous,
        id,
        pid: record.pid,
        phase,
        ...("exit" in record.state && { exitedAt: previous?.exitedAt ?? at }),
      });
      feed.note({ kind: phase, id, at });
    }
    // A failed history write cannot leave a stopped worker live.
    if (old?.meter !== undefined && old.phase === "live" && stopped(old, record)) {
      onPrompts?.(seat, { questions: 0, approvals: 0 });
      interventions.observe({
        seat,
        id: old.id,
        at,
        prior: old.meter,
        current: undefined,
        isPriorManaged: old.charge !== undefined,
        isCurrentManaged: false,
      });
    }
  };
}

// No polling per client: the registry and existing activity sweep already observe every seat.
// Neither terminal output nor question bodies enter the stream.
export type { Attempt, Meter, Usage } from "./fleet-turn.service.ts";
export function createFleetObserver(
  epoch: string,
  {
    now,
    ledger,
    onPrompts,
  }: {
    now(): number;
    ledger: Parameters<typeof createInterventions>[0];
    onPrompts?: PromptListener;
  },
): FleetObserver {
  const feed = createFleetFeed(epoch);
  const interventions = createInterventions(ledger);
  const entries = new Map<SeatName, Presence>();
  return {
    feed,
    interventions,
    renamed(seat: SeatName): void {
      feed.note({ kind: "renamed", id: entries.get(seat)?.id ?? seat, at: now() });
    },
    record: registryRecorder({ feed, entries, now, interventions, onPrompts }),
    noted(seat: SeatName, reading: StatusReading): void {
      const current = entries.get(seat);
      if (current === undefined || (current.activity !== undefined && current.activity.at > reading.at)) {
        return;
      }
      const previous = current.activity;
      current.activity = reading;
      if (
        previous?.state !== reading.state ||
        previous.source !== reading.source ||
        previous.uncertainty !== reading.uncertainty
      ) {
        feed.note({ kind: reading.state, id: current.id, at: reading.at });
      }
    },
    describe(row: SeatSummary): FleetSeat {
      const current = entries.get(row.seat);
      if (current?.id !== (row.id ?? row.seat) || current.pid !== row.pid) {
        return observationOf(row, undefined, now);
      }
      return observationOf(row, current, now);
    },
    matches(seat: SeatName, pid: number): boolean {
      const current = entries.get(seat);
      return current?.pid === pid && current.phase === "live";
    },
    meter: meterRecorder({ feed, interventions, entries, now, onPrompts }),
  };
}
