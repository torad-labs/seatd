import type { SeatFact } from "#features/seats/seat-facts.port.ts";
import type { StatusReading } from "#features/status/status-readings.port.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { createFleetFeed } from "./fleet-feed.service.ts";
import type { createInterventions } from "./fleet-interventions.service.ts";
import type { Charge, Meter } from "./fleet-turn.service.ts";

/*
 * How the fleet reads the seat service's committed facts (`seat-facts.port.ts`): each phase a seat enters once, under the
 * episode it is keyed by, and a stopped worker's open prompts ended in the intervention ledger.
 */

/** A seat's record change as the fleet reads it: the identity it is keyed by, its leader and its phase. */
interface Standing {
  readonly id: string;
  readonly pid: number | undefined;
  readonly phase: string;
}

function standingOf(fact: Exclude<SeatFact, { readonly kind: "removed" | "screen" }>): Standing {
  let id: string = fact.seat;
  if (fact.episode !== undefined) {
    id = formatSeatId(fact.episode);
  }
  if (fact.kind === "leaderReplaced") {
    return { id, pid: fact.pid, phase: "live" };
  }
  return { id, pid: fact.pid, phase: fact.phase };
}

/** The phases whose state carries the generation's exit. */
const EXIT_PHASES: ReadonlySet<string> = new Set(["exitedAwaitingScope", "settled", "stuck"]);

function isExitPhase(phase: string): boolean {
  return EXIT_PHASES.has(phase);
}

function stopped(old: Presence, standing: Standing | undefined): boolean {
  return standing?.phase !== "live" || old.pid !== standing.pid || standing.id !== old.id;
}

function sameProcess(old: Presence | undefined, id: string, pid: number | undefined): Presence | undefined {
  if (old?.id === id && old.pid === pid) {
    return old;
  }
  return undefined;
}

export interface Presence {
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

export type PromptListener = (seat: SeatName, counts: { approvals: number; questions: number }) => void;

export interface Recording {
  readonly onPrompts: PromptListener | undefined;
  readonly feed: ReturnType<typeof createFleetFeed>;
  readonly interventions: ReturnType<typeof createInterventions>;
  readonly entries: Map<SeatName, Presence>;
  now(): number;
}

export function factRecorder(recording: Recording): (fact: SeatFact) => void {
  const { feed, interventions, entries, now, onPrompts } = recording;
  return function recordFact(fact: SeatFact): void {
    if (fact.kind === "screen") {
      return;
    }
    const { seat } = fact;
    const old = entries.get(seat);
    const at = now();
    let standing: Standing | undefined;
    if (fact.kind === "removed") {
      entries.delete(seat);
      feed.note({ kind: "removed", id: old?.id ?? seat, at });
    } else {
      standing = standingOf(fact);
      const { id, pid, phase } = standing;
      const previous = sameProcess(old, id, pid);
      if (previous?.phase === phase) {
        return;
      }
      entries.set(seat, {
        // A leader switch starts a fresh process inside the same episode, even after adoption.
        isReplacement: old?.pid !== undefined && old.id === id && old.pid !== pid,
        ...previous,
        id,
        pid,
        phase,
        ...(isExitPhase(phase) && { exitedAt: previous?.exitedAt ?? at }),
      });
      feed.note({ kind: phase, id, at });
    }
    // A failed history write cannot leave a stopped worker live.
    if (old?.meter !== undefined && old.phase === "live" && stopped(old, standing)) {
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
