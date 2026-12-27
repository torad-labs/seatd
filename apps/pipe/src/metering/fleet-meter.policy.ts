import type { AdapterCatalog, AdapterFact, CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import { isCoreFact } from "@seatd/protocol/pipe-interfaces-core";
import type { BaselineKey } from "./fleet-meter.types.ts";

type MeterCoreFact = Extract<
  CoreFact,
  { readonly name: "input" | "turnOpened" | "turnEnded" | "promptOpened" | "promptSettled" | "usage" }
>;

type MeterValidation =
  | { readonly ok: true; readonly fact: MeterCoreFact }
  | { readonly ok: false; readonly reason: string };

const METER_FACT_NAMES: ReadonlySet<string> = new Set([
  "input",
  "turnOpened",
  "turnEnded",
  "promptOpened",
  "promptSettled",
  "usage",
]);

/** Whether a fact of this name is one the meter reads. */
function isMetered(name: string): boolean {
  return METER_FACT_NAMES.has(name);
}

function isMeterCoreFact(fact: CoreFact): fact is MeterCoreFact {
  return isMetered(fact.name);
}

function validateUsageFact(fact: Extract<CoreFact, { readonly name: "usage" }>): MeterValidation {
  const { measurement, mode, unit, provenance, quantity } = fact.payload;
  if (!Number.isFinite(quantity) || quantity < 0) {
    return { ok: false, reason: "usage quantity must be finite and non-negative" };
  }
  if (measurement === "context") {
    if (mode !== "snapshot" || unit !== "tokens") {
      return { ok: false, reason: "context usage must be a token snapshot" };
    }
    return { ok: true, fact };
  }
  if (mode === "snapshot") {
    return { ok: false, reason: "snapshot mode is reserved for context measurements" };
  }
  if (provenance === "seatd_context_tokens") {
    return { ok: false, reason: "context token provenance cannot be billed as spend or burn" };
  }
  if (measurement === "tokens" && unit !== "tokens") {
    return { ok: false, reason: "token measurement requires tokens unit" };
  }
  if (measurement === "spend" && unit.toLowerCase() !== "usd") {
    return { ok: false, reason: "spend measurement requires USD unit" };
  }
  if (measurement === "time" && unit !== "ms" && unit !== "s") {
    return { ok: false, reason: "time measurement requires ms or s unit" };
  }
  return { ok: true, fact };
}

function validateMeterFact(fact: AdapterFact, catalog: AdapterCatalog): MeterValidation {
  if (!isCatalogFact(fact, catalog)) {
    return { ok: false, reason: "fact rejected by adapter catalog" };
  }
  if (!isCoreFact(fact)) {
    return { ok: false, reason: "fact does not match core interface schema" };
  }
  if (!isMeterCoreFact(fact)) {
    return { ok: false, reason: `fact ${fact.name} is outside metering scope` };
  }
  if (fact.name === "usage") {
    return validateUsageFact(fact);
  }
  return { ok: true, fact };
}

function baselineKeyString(key: BaselineKey): string {
  return JSON.stringify([key.generation, key.scope, key.measurement, key.unit, key.provenance]);
}

interface CumulativeStep {
  readonly delta: number;
  readonly nextBaseline: number;
}

/**
 * Computes the incremental delta from a cumulative measurement while guarding against pre-resume
 * over-billing and decreasing resets.
 */
function computeCumulativeDelta(
  previous: number | undefined,
  current: number,
  options: { readonly baselineMode: "observe-first" | "zero" },
): CumulativeStep {
  if (previous === undefined) {
    if (options.baselineMode === "zero") {
      return { delta: current, nextBaseline: current };
    }
    return { delta: 0, nextBaseline: current };
  }
  if (current < previous) {
    return { delta: 0, nextBaseline: current };
  }
  return { delta: current - previous, nextBaseline: current };
}

export type { CumulativeStep, MeterCoreFact, MeterValidation };
export { baselineKeyString, computeCumulativeDelta, isMetered, validateMeterFact };
