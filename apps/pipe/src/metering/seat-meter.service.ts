import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { type MeterCoreFact, validateMeterFact } from "./fleet-meter.policy.ts";
import type { AttemptMeterTotals } from "./fleet-meter.types.ts";
import {
  applyPrompt,
  applyUsage,
  attemptTotals,
  deltaOf,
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
  /** The last total of the running count. A total of another scope begins the count again, and none goes back. */
  readonly #baselines = new Map<string, number>();
  /** The open prompts the conversation itself asked. One of a subagent, or asked between turns, is none of them. */
  readonly #turnPrompts = new Set<string>();
  #scope: string | undefined;
  #generation = 0;

  constructor(catalog: AdapterCatalog) {
    this.#catalog = catalog;
  }

  /** Whether the conversation itself waits on a person, which keeps its turn open. */
  get isTurnWaiting(): boolean {
    return this.#turnPrompts.size > 0;
  }

  /** Another program runs: what the one before it still asked is over, and its window is not the new one's. */
  replaced(generation: number, at: number): void {
    if (generation > this.#generation) {
      this.#generation = generation;
      this.#baselines.clear();
      this.#turnPrompts.clear();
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
      this.#noteTurnPrompt(fact);
      applyPrompt(this.#attempt, fact, at);
    } else if (fact.name === "usage") {
      const { mode, scope } = fact.payload;
      if (mode === "cumulative" && scope !== this.#scope) {
        this.#scope = scope;
        this.#baselines.clear();
      }
      applyUsage(this.#attempt, fact, deltaOf(this.#baselines, fact, "observe-first"));
    }
  }

  #noteTurnPrompt(fact: Extract<MeterCoreFact, { readonly name: "promptOpened" | "promptSettled" }>): void {
    if (fact.name === "promptSettled") {
      this.#turnPrompts.delete(fact.payload.prompt);
    } else if (fact.payload.agent === undefined && fact.payload.isBetweenTurns === undefined) {
      this.#turnPrompts.add(fact.payload.prompt);
    }
  }

  totals(at: number): AttemptMeterTotals {
    return attemptTotals(this.#attempt, at);
  }
}

export { SeatMeter };
