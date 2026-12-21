import type { AdapterFact, EvidenceKind, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { createInteractionTrace, type InteractionTrace } from "../../acp/acp-interaction.service.ts";
import type {
  InputFact,
  InteractionFact,
  TurnEndedFact,
  TurnOutcome,
} from "../../acp/acp-interaction.types.ts";
import type { Evidence } from "../pipe-evidence.service.ts";

// Translate the existing bridge witness, including its step/tail reconciliation,
// into the generation-local causal graph. The opener is pending until confirmed.
class Conversation {
  readonly source: Evidence;
  readonly trace: InteractionTrace;
  readonly facts: AdapterFact[] = [];
  readonly inputs = new Map<string, string>();
  readonly unread = new Set<string>();
  active: { turn: string; opener: string | null; id: string; stops: string[] } | undefined;
  constructor(source: Evidence) {
    this.source = source;
    this.trace = createInteractionTrace({
      source: source.catalog.adapter,
      observe: (event: InteractionFact) => this.observe(event),
    });
    this.trace.bind(this, String(source.generation));
  }
  emit(name: string, payload: Fields, parents: string[] = [], evidence: EvidenceKind = "protocol"): string {
    const fact = this.source.fact(name, payload, { parents, evidence });
    this.facts.push(fact);
    return fact.id;
  }
  get parents(): string[] {
    if (this.active === undefined) {
      return [];
    }
    return [this.active.id];
  }
  observe(event: InteractionFact): void {
    if (event.kind === "input") {
      this.input(event);
    }
    if (event.kind !== "turn") {
      return;
    }
    if (event.status === "ended") {
      this.end(event);
      return;
    }
    const { opener } = event;
    const turn = `${this.source.generation}:${event.turn}`;
    const parent = this.inputs.get(opener ?? "");
    const id = this.emit(
      "turnOpened",
      { turn, opener },
      [parent].filter((value): value is string => value !== undefined),
    );
    this.active = { turn, opener, id, stops: [] };
  }
  input(event: InputFact): void {
    const { input } = event;
    const parent = this.inputs.get(input);
    const parents: string[] = [];
    if (parent !== undefined) {
      parents.push(parent);
    }
    let status: string = event.status;
    if (status === "admitted") {
      status = "accepted";
    }
    let turn: string | undefined;
    if (event.turn !== undefined && this.active !== undefined) {
      ({ turn } = this.active);
      parents.push(this.active.id);
    }
    let evidence: EvidenceKind = "protocol";
    if (event.evidence === "read") {
      evidence = "read";
    }
    const id = this.emit(
      "input",
      {
        input,
        status,
        ...(turn !== undefined && { turn }),
        ...(event.reason !== undefined && { reason: event.reason }),
      },
      parents,
      evidence,
    );
    if (status === "dispatched") {
      this.unread.add(input);
    } else {
      this.unread.delete(input);
    }
    this.inputs.set(input, id);
  }
  end(event: TurnEndedFact): void {
    const { active } = this;
    if (active === undefined) {
      return;
    }
    const { opener, reply, contributors, outcome } = event;
    const unconfirmed = [...event.unconfirmed];
    if (opener !== null && event.openerEvidence === undefined && !this.dropped.has(opener)) {
      unconfirmed.push(opener);
    }
    let text: string | null = null;
    if (outcome === "succeeded") {
      text = reply?.text ?? "";
    }
    this.emit(
      "turnEnded",
      {
        turn: active.turn,
        opener,
        contributors: contributors.map((c) => c.input),
        unconfirmed,
        status: outcome,
        reply: text,
      },
      [active.id, ...active.stops],
      reply?.evidence,
    );
    this.active = undefined;
    this.unread.clear();
  }
  readonly dropped = new Set<string>();
  admit(input: string): void {
    this.trace.admit(input, { origin: "inbox", isAnonymous: false });
  }
  dispatch(input: string): void {
    this.trace.dispatch(this, [input]);
    if (this.active === undefined) {
      this.trace.openTurn(this, input);
    }
  }
  confirm(input: string, evidence: "read" | "protocol" = "protocol"): void {
    this.trace.confirm(this, { input, evidence });
  }
  finish(outcome: TurnOutcome, wasRefused = false): void {
    const { active } = this;
    if (active === undefined) {
      return;
    }
    if (wasRefused && active.opener !== null) {
      this.dropped.add(active.opener);
    }
    this.trace.endTurn(this, {
      opener: active.opener,
      outcome,
      isOpenerRefused: wasRefused,
      stopReason: undefined,
    });
  }
  stopped(): void {
    const { active } = this;
    if (active !== undefined) {
      active.stops.push(this.emit("interruptAcknowledged", { turn: active.turn }, [active.id]));
    }
  }
}

export { Conversation };
