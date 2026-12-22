import type { CoreFact, CorePayloads } from "./pipe-interfaces.types.ts";

type Input = Extract<CoreFact, { name: "input" }>;
type End = Extract<CoreFact, { name: "turnEnded" }>;
interface Turn {
  id: string;
  opener: string | null;
  entered: Set<string>;
  pending: Set<string>;
  interrupts: Set<string>;
}
function same(actual: readonly string[], expected: Set<string>): boolean {
  return actual.length === expected.size && actual.every((id) => expected.has(id));
}
function checkSeal(fact: End, turn: Turn): void {
  const { opener, contributors, unconfirmed, status } = fact.payload;
  if (opener !== turn.opener || !fact.parents.includes(turn.id)) {
    throw new Error("changed turn opener or parent");
  }
  if (
    turn.interrupts.size > 0 &&
    (status !== "interrupted" || !Array.from(turn.interrupts).every((id) => fact.parents.includes(id)))
  ) {
    throw new Error("interrupt acknowledged without causal stop");
  }
  if (status === "interrupted" && fact.evidence !== "protocol" && fact.evidence !== "process") {
    throw new Error("missing stop evidence");
  }
  if (opener !== null && !turn.entered.delete(opener) && status === "succeeded") {
    throw new Error("opener never entered");
  }
  if (!(same(contributors, turn.entered) && same(unconfirmed, turn.pending))) {
    throw new Error("unsealed contributors or unconfirmed inputs");
  }
}
const NEXT: Readonly<Record<CorePayloads["input"]["status"], readonly string[]>> = {
  accepted: ["dispatched", "withdrawn", "dropped"],
  dispatched: ["entered", "absorbed", "uncertain", "requeued", "withdrawn", "dropped"],
  // The program was lost before it did anything with it, and another is to be given it.
  entered: ["requeued"],
  absorbed: ["requeued"],
  uncertain: [],
  requeued: ["dispatched", "withdrawn", "dropped"],
  withdrawn: [],
  dropped: [],
};

/** Where an input is its turn's: only that turn can say more of it. */
const IN_TURN: ReadonlySet<CorePayloads["input"]["status"]> = new Set(["dispatched", "entered", "absorbed"]);

/** Where an input can be left when all is over: nobody has it, or a turn did. */
const SETTLED: ReadonlySet<CorePayloads["input"]["status"]> = new Set([
  "entered",
  "absorbed",
  "uncertain",
  "withdrawn",
  "dropped",
]);

class ConversationTrace {
  readonly inputs: Map<string, Input> = new Map<string, Input>();
  readonly turns: Map<string, Turn> = new Map<string, Turn>();
  readonly seen: Set<string> = new Set<string>();
  get isPending(): boolean {
    return (
      this.turns.size > 0 || Array.from(this.inputs.values()).some((f) => !SETTLED.has(f.payload.status))
    );
  }
  carries(fact: CoreFact, parent: string): boolean {
    let key: string | undefined;
    if (fact.name === "input") {
      key = fact.payload.input;
    } else if (fact.name === "turnOpened" && fact.payload.opener !== null) {
      key = fact.payload.opener;
    }
    if (key === undefined) {
      return false;
    }
    const prior = this.inputs.get(key);
    return prior?.payload.status === "requeued" && prior.id === parent;
  }
  advance(): void {
    // Only explicitly deferred work crosses a generation. Turn ids stay source-wide.
    for (const [input, last] of this.inputs) {
      if (last.payload.status !== "requeued") {
        if (!SETTLED.has(last.payload.status)) {
          throw new Error("unfinished input at generation change");
        }
        this.inputs.delete(input);
      }
    }
    this.checkTurns();
  }
  checkInput(fact: Input): void {
    const { input, status, turn } = fact.payload;
    const last = this.inputs.get(input);
    if (
      (last === undefined && status !== "accepted") ||
      (last !== undefined && !(NEXT[last.payload.status].includes(status) && fact.parents.includes(last.id)))
    ) {
      throw new Error("input transition or parent");
    }
    if (
      last !== undefined &&
      IN_TURN.has(last.payload.status) &&
      last.payload.turn !== undefined &&
      last.payload.turn !== turn
    ) {
      throw new Error("input changed dispatched turn");
    }
    if (turn !== undefined) {
      const active = this.turns.get(turn);
      if (active === undefined || !fact.parents.includes(active.id)) {
        throw new Error("input outside its turn");
      }
      ConversationTrace.join(fact, active);
    } else if (status === "entered" || status === "absorbed" || status === "requeued") {
      throw new Error("input missing turn");
    }
    this.inputs.set(input, fact);
  }
  static join(fact: Input, turn: Turn): void {
    const { input, status } = fact.payload;
    if (status === "accepted") {
      throw new Error("acceptance before turn assignment");
    }
    if (status === "dispatched" || status === "uncertain") {
      turn.pending.add(input);
      return;
    }
    turn.pending.delete(input);
    if (status === "requeued") {
      turn.entered.delete(input);
    }
    if (status !== "entered" && status !== "absorbed") {
      return;
    }
    if (fact.evidence !== "protocol" && fact.evidence !== "read") {
      throw new Error("input lacks entry evidence");
    }
    if ((status === "entered") !== (turn.opener === input)) {
      throw new Error("wrong opener or absorbed input");
    }
    turn.entered.add(input);
  }
  check(
    fact: Extract<
      CoreFact,
      { name: "input" | "turnOpened" | "turnEnded" | "said" | "interruptAcknowledged" }
    >,
  ): void {
    if (fact.name === "input") {
      this.checkInput(fact);
      return;
    }
    const { turn } = fact.payload;
    if (fact.name === "turnOpened") {
      const { opener } = fact.payload;
      const parent = this.inputs.get(opener ?? "");
      if (this.seen.has(turn)) {
        throw new Error("turn reused");
      }
      if (
        opener !== null &&
        (parent === undefined ||
          !["accepted", "requeued", "dispatched"].includes(parent.payload.status) ||
          !fact.parents.includes(parent.id))
      ) {
        throw new Error("opener lacks accepted input");
      }
      this.seen.add(turn);
      this.turns.set(turn, {
        id: fact.id,
        opener,
        entered: new Set(),
        pending: new Set(),
        interrupts: new Set(),
      });
      return;
    }
    const active = this.turns.get(turn);
    if (active === undefined || !fact.parents.includes(active.id)) {
      throw new Error("turn already ended or unknown");
    }
    if (fact.name === "said") {
      return;
    }
    if (fact.name === "interruptAcknowledged") {
      active.interrupts.add(fact.id);
      return;
    }
    checkSeal(fact, active);
    this.turns.delete(turn);
  }
  checkTurns(): void {
    for (const turn of this.turns.values()) {
      if (turn.interrupts.size > 0) {
        throw new Error("interrupt acknowledged without causal stop");
      }
    }
    if (this.turns.size > 0) {
      throw new Error("unfinished turn");
    }
  }
  finish(): void {
    this.checkTurns();
    if (this.isPending) {
      throw new Error("unfinished turn or input");
    }
  }
}

export { ConversationTrace };
