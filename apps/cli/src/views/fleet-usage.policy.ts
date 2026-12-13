import { spanText } from "./age-text.policy.ts";

const COST_DECIMALS = 6;
export const INSPECT_AFTER_MS = 900_000;

export function humanWait(ms: number | null | undefined): string {
  if (ms === undefined || ms === null) {
    return "human wait ?";
  }
  return `human wait ${spanText({ at: 0, now: ms })}`;
}

export function dollars(value: number | undefined | null): string {
  if (value === undefined || value === null) {
    return "?";
  }
  if (value > 0 && value < 10 ** -COST_DECIMALS) {
    return "<0.000001";
  }
  return String(Number(value.toFixed(COST_DECIMALS)));
}

export function usage(row: {
  readonly tokens?: number | null;
  readonly budgetTokens?: number;
  readonly costUsd?: number | null;
  readonly isMetered?: boolean;
  readonly isPipe?: boolean;
}): string {
  let tokens = String(row.tokens ?? "?");
  if (row.budgetTokens !== undefined) {
    tokens += `/${row.budgetTokens}`;
  }
  let qualifier = "";
  if (row.isMetered === false && row.isPipe === true) {
    qualifier = "  unmetered now";
  }
  return `${tokens} tokens  $${dollars(row.costUsd)}${qualifier}`;
}
