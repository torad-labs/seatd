import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { ResultRead } from "../pipe/pipe-result.policy.ts";
import { type Reading, turnReadingOf } from "./claude-usage.policy.ts";
import type { Evidence } from "./pipe-evidence.service.ts";

/** The turn usage belongs to, and the fact that says so. */
interface Spent {
  readonly turn: string;
  readonly id: string;
}

const UNNAMED = "result.unidentified";

function tokenSource(isNamed: boolean, isPrompt: boolean): "prompt.usage" | "result.usage" | typeof UNNAMED {
  if (!isNamed) {
    return UNNAMED;
  }
  if (isPrompt) {
    return "prompt.usage";
  }
  return "result.usage";
}

/**
 * What a program says it used. A result's dollars are a session's total so far, which may include what was spent
 * before this launch, so they mean something only beside the total before them. Totals that can be compared share a
 * scope: the session, and a number once something came between two of them that breaks the comparison.
 */
class ClaudeUsage {
  readonly source: Evidence;
  last: (Reading & { readonly isNamed: boolean }) | undefined;
  run = 1;
  constructor(source: Evidence) {
    this.source = source;
  }
  /** Measured of a turn, or of the session between two. */
  measured(
    quantity: number,
    { spent, ...payload }: { readonly spent: Spent | undefined } & Readonly<Record<string, unknown>>,
  ): AdapterFact {
    const parents: string[] = [];
    if (spent !== undefined) {
      parents.push(spent.id);
    }
    return this.source.fact(
      "usage",
      { quantity, unit: "tokens", scope: spent?.turn ?? "session", ...payload },
      { parents },
    );
  }
  /** The next total has nothing before it to be compared with. */
  unchain(): void {
    if (this.last !== undefined) {
      this.last = undefined;
      this.run += 1;
    }
  }
  spend(current: Reading, spent: Spent | undefined, isNamed: boolean): AdapterFact {
    if (this.last?.session !== current.session || this.last.isNamed !== isNamed) {
      this.unchain();
    }
    this.last = { ...current, isNamed };
    let scope = current.session;
    if (this.run > 1) {
      scope = `${scope}:${this.run}`;
    }
    let provenance = "result.total_cost_usd";
    if (!isNamed) {
      provenance = UNNAMED;
    }
    return this.measured(current.total, {
      spent,
      unit: "USD",
      scope,
      mode: "cumulative",
      measurement: "spend",
      provenance,
    });
  }
  /** A result that counts. One with no identity may have been seen before, and its usage says that nobody can tell. */
  of({ disposition, frame }: ResultRead, spent: Spent | undefined): AdapterFact[] {
    if (frame === undefined) {
      return [];
    }
    const isNamed = disposition === "fresh";
    const { tokens, isPrompt, current, contextTokens } = turnReadingOf(frame);
    const facts: AdapterFact[] = [];
    if (tokens !== undefined) {
      const provenance = tokenSource(isNamed, isPrompt);
      facts.push(this.measured(tokens, { spent, mode: "incremental", measurement: "tokens", provenance }));
    }
    if (current === undefined) {
      this.unchain();
    } else {
      facts.push(this.spend(current, spent, isNamed));
    }
    if (contextTokens !== undefined) {
      facts.push(this.context(contextTokens, spent, "seatd_context_tokens"));
    }
    return facts;
  }
  context(quantity: number, spent: Spent | undefined, provenance: string): AdapterFact {
    return this.measured(quantity, { spent, mode: "snapshot", measurement: "context", provenance });
  }
  /** A result seen before. Its older total cannot be ahead of the last one, and if it is, the two disagree. */
  again(frame: Fields): void {
    const { current } = turnReadingOf(frame);
    if (this.last?.session === current?.session && (current?.total ?? 0) > (this.last?.total ?? 0)) {
      this.unchain();
    }
  }
}

export { ClaudeUsage, UNNAMED };
