import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { validateMeterFact } from "./fleet-meter.policy.ts";
import type { AttemptMeterTotals } from "./fleet-meter.types.ts";
import {
  applyPrompt,
  applyUsage,
  attemptTotals,
  deltaOf,
  isWaiting,
  leaveProgram,
  type MutableAttempt,
  newAttempt,
} from "./fleet-meter-attempt.service.ts";

/**
 * The fleet meter's count for a session that is one account from its first fact to its last, each told once and in
 * order, as while it runs. With nobody to tell apart it keeps the totals alone, however long the session goes on.
 */
class SeatMeter {
  readonly #catalog: AdapterCatalog;
  readonly #attempt: MutableAttempt = newAttempt({ attemptId: "seat", owner: "seat" });
  readonly #baselines = new Map<string, number>();
  #generation = 0;

  constructor(catalog: AdapterCatalog) {
    this.#catalog = catalog;
  }

  get isWaiting(): boolean {
    return isWaiting(this.#attempt);
  }

  /** Another program runs: what the one before it still asked is over, and its window is not the new one's. */
  replaced(generation: number, at: number): void {
    if (generation > this.#generation) {
      this.#generation = generation;
      this.#baselines.clear();
      leaveProgram(this.#attempt, at);
    }
  }

  consumeFact(told: AdapterFact, at: number): void {
    const read = validateMeterFact(told, this.#catalog);
    if (!read.ok) {
      return;
    }
    const { fact } = read;
    this.replaced(fact.generation, at);
    if (fact.name === "turnOpened") {
      this.#attempt.turnsOpened += 1;
    } else if (fact.name === "turnEnded") {
      this.#attempt.turnsEnded += 1;
    } else if (fact.name === "promptOpened" || fact.name === "promptSettled") {
      applyPrompt(this.#attempt, fact, at);
    } else if (fact.name === "usage") {
      applyUsage(this.#attempt, fact, deltaOf(this.#baselines, fact, "observe-first"));
    }
  }

  totals(at: number): AttemptMeterTotals {
    return attemptTotals(this.#attempt, at);
  }
}

export { SeatMeter };
