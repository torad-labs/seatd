import type { FleetTask } from "@seatd/protocol/fleet";

type Attempt = Pick<FleetTask, "id" | "attempt">;
type Usage = Pick<FleetTask, "tokens" | "costUsd" | "humanWaitMs">;

interface Meter extends Usage {
  readonly isTurnOpen: boolean;
  readonly isMetered: boolean;
  readonly questions: number;
  readonly approvals?: number;
  readonly results: number;
  readonly contextTokens?: number;
}

interface MeterOptions {
  readonly input: Meter;
  owner(isRegistration: boolean): Attempt | undefined;
  account(attempt: Attempt, delta: Usage): void;
}

interface Charge {
  readonly owner: Attempt;
  readonly start: Meter;
}

function accountResult({ owner, start }: Charge, { input, account }: MeterOptions): boolean {
  // Tokens and cost first appear with their first increment. Wait counters, when
  // supported, are present even at zero. Never charge a missing wait baseline.
  const tokens = (input.tokens ?? 0) - (start.tokens ?? 0);
  const costUsd = (input.costUsd ?? 0) - (start.costUsd ?? 0);
  // A prompt open as the turn began was asked before it, by a subagent of an earlier turn, and the one wait clock
  // cannot tell its time from this turn's own.
  const isEarlierOpen = start.questions + (start.approvals ?? 0) > 0;
  let humanWaitMs: number | undefined;
  if (input.humanWaitMs !== undefined && start.humanWaitMs !== undefined && !isEarlierOpen) {
    humanWaitMs = input.humanWaitMs - start.humanWaitMs;
  }
  if (tokens > 0 || costUsd > 0 || humanWaitMs !== undefined) {
    account(owner, {
      ...(tokens > 0 && { tokens }),
      ...(costUsd > 0 && { costUsd }),
      ...(humanWaitMs !== undefined && { humanWaitMs }),
    });
    return true;
  }
  return false;
}

// Keep both owner and cumulative baseline through intermediate prompts, answers and
// context readings. Only a single result closes a billable turn; a coalesced batch
// can provide a baseline for the next turn but cannot be split among prior owners.
function updateTurn(
  current: { readonly isReplacement: boolean; turn?: Meter; charge?: Charge | undefined },
  options: MeterOptions,
): boolean {
  const { turn: prior, charge } = current;
  const { input } = options;
  let next = charge;
  if (!input.isTurnOpen) {
    next = undefined;
  } else if (prior?.isTurnOpen !== true || prior.results !== input.results) {
    const owner = options.owner(prior === undefined && !current.isReplacement);
    next = undefined;
    if (owner !== undefined) {
      next = { owner, start: input };
    }
  }
  const hasUsage =
    charge !== undefined && input.results === charge.start.results + 1 && accountResult(charge, options);
  current.charge = next;
  current.turn = input;
  return hasUsage;
}

function isOlderSample(input: Meter, prior: Meter): boolean {
  return (
    input.results < prior.results ||
    (input.tokens ?? 0) < (prior.tokens ?? 0) ||
    (input.costUsd ?? 0) < (prior.costUsd ?? 0) ||
    (input.humanWaitMs ?? 0) < (prior.humanWaitMs ?? 0)
  );
}

function meterChange(
  prior: Meter | undefined,
  input: Meter,
): "questions" | "approvals" | "usage" | undefined {
  if (prior?.questions !== input.questions) {
    return "questions";
  }
  if (prior.approvals !== input.approvals) {
    return "approvals";
  }
  if (
    prior.isMetered !== input.isMetered ||
    prior.tokens !== input.tokens ||
    prior.costUsd !== input.costUsd ||
    prior.humanWaitMs !== input.humanWaitMs ||
    prior.contextTokens !== input.contextTokens ||
    prior.results !== input.results
  ) {
    return "usage";
  }
  return undefined;
}

export type { Attempt, Charge, Meter, MeterOptions, Usage };
export { isOlderSample, meterChange, updateTurn };
