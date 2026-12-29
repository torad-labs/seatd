import type { AdapterFact, EvidenceKind, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { createInteractionTrace, type InteractionTrace } from "../../acp/acp-interaction.service.ts";
import type { InputFact, TurnEndedFact, TurnOutcome } from "../../acp/acp-interaction.types.ts";
import type { SessionFact } from "../../acp/acp-interaction-work.types.ts";
import type { Evidence } from "../pipe-evidence.service.ts";

// Translate the existing bridge witness, including its step/tail reconciliation,
// into the generation-local causal graph. The opener is pending until confirmed.
class Conversation {
  readonly source: Evidence;
  readonly trace: InteractionTrace;
  readonly facts: AdapterFact[] = [];
  readonly inputs = new Map<string, { id: string; pending: InputFact | undefined }>();
  readonly unread = new Set<string>();
  /** The inputs that joined the turn, and those given into it that nothing confirmed or took back by its end. */
  readonly absorbed = new Set<string>();
  readonly uncertain = new Set<string>();
  active:
    | { turn: string; opener: string | null; id: string; stops: string[]; isAwaitingEntry: boolean }
    | undefined;
  constructor(source: Evidence) {
    this.source = source;
    this.trace = createInteractionTrace({
      source: source.catalog.adapter,
      observe: (event: SessionFact) => this.observe(event),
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
  #idOf(turn: string): string {
    return `${this.source.generation}:${turn}`;
  }
  /** Whether the open turn is the one the program calls `turn`. */
  isOpen(turn: string): boolean {
    return this.active?.turn === this.#idOf(turn);
  }
  observe(event: SessionFact): void {
    if (event.kind === "input") {
      if (event.status === "entered") {
        if (this.active?.opener !== event.input || event.turn === undefined || !this.isOpen(event.turn)) {
          return;
        }
        this.active.isAwaitingEntry = false;
      }
      this.input(event);
      return;
    }
    if (event.kind !== "turn") {
      return;
    }
    if (event.status === "ended") {
      this.end(event);
      return;
    }
    // The program has one turn at a time, so whatever told the end of the last one was missed.
    this.end(
      { outcome: "lost", reply: undefined },
      "the program opened another turn before it ended this one",
    );
    this.absorbed.clear();
    this.uncertain.clear();
    const { opener } = event;
    const turn = this.#idOf(event.turn);
    const parent = this.inputs.get(opener ?? "")?.id;
    const id = this.emit(
      "turnOpened",
      { turn, opener },
      [parent].filter((value): value is string => value !== undefined),
    );
    this.active = { turn, opener, id, stops: [], isAwaitingEntry: opener !== null };
  }
  input(event: InputFact): void {
    const { input } = event;
    const parent = this.inputs.get(input)?.id;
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
        ...(event.hookReply !== undefined && { hookReply: event.hookReply }),
        ...(event.failedAttempt !== undefined && { failedAttempt: event.failedAttempt }),
      },
      parents,
      evidence,
    );
    if (status === "dispatched") {
      this.unread.add(input);
    } else {
      this.unread.delete(input);
    }
    if (status === "absorbed") {
      this.absorbed.add(input);
    } else if (status === "requeued") {
      this.absorbed.delete(input);
    } else if (status === "uncertain" && turn !== undefined) {
      this.uncertain.add(input);
    }
    this.remember(event, id);
  }

  private remember(event: InputFact, id: string): void {
    let pending: InputFact | undefined;
    if (event.status === "admitted" || event.status === "dispatched" || event.status === "requeued") {
      pending = event;
    }
    this.inputs.set(event.input, { id, pending });
  }

  /** Retirement reads the same evidence as dispatch. Settled inputs retain only their causal id. */
  *pendingInputs(): IterableIterator<InputFact> {
    for (const { pending } of this.inputs.values()) {
      if (pending !== undefined) {
        yield pending;
      }
    }
  }
  /** `detail` is what the program said of a turn that did not succeed. */
  end({ outcome, reply }: Pick<TurnEndedFact, "outcome" | "reply">, detail = ""): void {
    const { active } = this;
    if (active === undefined) {
      return;
    }
    // A prompt can finish before a steered prompt fails. The turn's outcome alone cannot
    // prove its opener was read. Preserve the visible transcript but don't certify a reply.
    let status = outcome;
    let text: string | null = null;
    let evidence: EvidenceKind | undefined;
    let said: Fields = {};
    if (outcome === "succeeded" && active.isAwaitingEntry) {
      status = "incomplete";
      said = { detail: "the opener's entry was not confirmed" };
    } else if (outcome === "succeeded") {
      text = reply?.text ?? "";
      evidence = reply?.evidence;
    } else if (detail.length > 0) {
      said = { detail };
    }
    this.emit(
      "turnEnded",
      {
        turn: active.turn,
        opener: active.opener,
        contributors: [...this.absorbed],
        unconfirmed: [...this.uncertain],
        status,
        reply: text,
        ...said,
      },
      [active.id, ...active.stops],
      evidence,
    );
    this.active = undefined;
    this.unread.clear();
  }
  admit(input: string): void {
    this.trace.admit(input, { origin: "inbox", isAnonymous: false });
  }
  dispatch(input: string): void {
    this.trace.dispatch(this, [input]);
    if (this.active === undefined) {
      this.trace.openTurn(this, input);
    }
  }
  confirm(input: string): void {
    this.trace.confirm(this, { input, evidence: "protocol" });
  }
  finish(outcome: TurnOutcome, wasRefused = false): void {
    const { active } = this;
    if (active === undefined) {
      return;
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
