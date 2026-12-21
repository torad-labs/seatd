import { ConversationTrace } from "./pipe-conformance-conversation.ts";
import { Entities } from "./pipe-conformance-entities.ts";
import { Processes } from "./pipe-conformance-process.ts";
import type { AdapterFact, CoreFact, InterfaceName } from "./pipe-interfaces.types.ts";
import { isAdapterFact, isInterface } from "./pipe-interfaces-catalog.ts";
import { CORE, isCoreFact, isCoreName } from "./pipe-interfaces-core.ts";

type Verdict =
  | { ok: true; unchecked: readonly InterfaceName[] }
  | { ok: false; index: number; reason: string; counterexample: readonly AdapterFact[] };

class Trace {
  readonly conversation = new ConversationTrace();
  readonly entities = new Entities();
  readonly processes = new Processes();
  readonly queued: Set<string> = new Set<string>();
  readonly seen: Map<string, number> = new Map<string, number>();
  readonly exercised: Set<InterfaceName> = new Set<InterfaceName>();
  generation = 0;
  revision = "";
  readonly totals = new Map<string, number>();
  usage(fact: Extract<CoreFact, { name: "usage" }>): void {
    const { measurement, mode, unit, scope, quantity, provenance } = fact.payload;
    if (
      (measurement === "context") !== (mode === "snapshot") ||
      (measurement === "context" && unit !== "tokens") ||
      (measurement === "spend" && unit === "tokens") ||
      (provenance === "seatd_context_tokens" && measurement !== "context")
    ) {
      throw new Error("context is a token snapshot, never spend");
    }
    if (mode === "cumulative") {
      const key = JSON.stringify([scope, measurement, unit, provenance]);
      if (quantity < (this.totals.get(key) ?? 0)) {
        throw new Error("decreasing cumulative usage");
      }
      this.totals.set(key, quantity);
    }
  }
  advance(generation: number): void {
    if (generation < this.generation) {
      throw new Error("retired generation");
    }
    if (generation === this.generation) {
      return;
    }
    this.conversation.advance();
    this.settled();
    this.generation = generation;
  }
  settled(): void {
    if (this.entities.prompts.size > 0 || this.queued.size > 0) {
      throw new Error("open prompt or queued action");
    }
  }
  drain(barrier: string): void {
    if (this.queued.size > 0) {
      throw new Error("transport queue not empty");
    }
    if (barrier === "transport") {
      return;
    }
    if (this.conversation.isPending || this.entities.prompts.size > 0) {
      throw new Error("unsettled interaction or deferred input");
    }
    if (barrier === "handover" && (this.entities.hasSurvivor || this.processes.hasSurvivor)) {
      throw new Error("surviving child or task");
    }
  }
  check(fact: CoreFact): void {
    switch (fact.name) {
      case "processStarted":
      case "processExited":
      case "outputClosed":
      case "launcherClosed":
        this.processes.check(fact);
        if (fact.name === "launcherClosed") {
          this.entities.clearUnverifiedOnLauncherClose(fact.payload.isComplete);
        }
        return;
      case "taskStarted":
      case "taskEnded":
        this.entities.task(fact);
        return;
      case "promptOpened":
      case "promptSettled":
        this.entities.prompt(fact);
        return;
      case "turnOpened":
      case "turnEnded":
      case "input":
      case "interruptAcknowledged":
        this.conversation.check(fact);
        return;
      case "queue": {
        const { action, status } = fact.payload;
        if (status === "queued") {
          if (this.queued.has(action)) {
            throw new Error("duplicate queue action");
          }
          this.queued.add(action);
        } else if (!this.queued.delete(action)) {
          throw new Error("unknown queue action");
        }
        return;
      }
      case "drain":
        this.drain(fact.payload.barrier);
        return;
      case "usage":
        this.usage(fact);
        return;
      case "progress":
        return;
      default:
        throw new Error("unsupported core fact");
    }
  }
  read(fact: AdapterFact, claims: readonly InterfaceName[]): void {
    if (!isAdapterFact(fact) || this.seen.has(fact.id)) {
      throw new Error("invalid fact or duplicate identity");
    }
    if (fact.generation === this.generation && fact.revision !== this.revision) {
      throw new Error("catalog revision changed without replacement");
    }
    this.advance(fact.generation);
    this.revision = fact.revision;
    if (fact.parents.some((parent) => !this.seen.has(parent))) {
      throw new Error("missing causal parent");
    }
    this.seen.set(fact.id, fact.generation);
    if (!isCoreName(fact.name)) {
      return;
    }
    const contract = CORE[fact.name];
    if (!(claims.includes(contract) || claims.includes("drain@1"))) {
      return;
    }
    if (!isCoreFact(fact)) {
      throw new Error(`invalid ${contract} ${fact.name} payload`);
    }
    if (
      contract !== "process@1" &&
      contract !== "task@1" &&
      fact.parents.some(
        (parent) => this.seen.get(parent) !== fact.generation && !this.conversation.carries(fact, parent),
      )
    ) {
      throw new Error("stale generation parent");
    }
    if (fact.name !== "queue") {
      this.exercised.add(contract);
    }
    this.check(fact);
  }
  finish(claims: readonly InterfaceName[]): void {
    this.conversation.finish();
    this.settled();
    if (this.entities.tasks.size > 0) {
      throw new Error("unfinished task");
    }
    if (claims.includes("process@1") && !this.processes.isClosed) {
      throw new Error("missing launcher closure");
    }
    for (const name of claims) {
      if (!(name.includes("/") || this.exercised.has(name))) {
        throw new Error(`no evidence for ${name}`);
      }
    }
  }
}

/** A complete recording of one source. Domain contracts are named explicitly in unchecked. */
function verifyInterfaceConformance(
  trace: readonly AdapterFact[],
  claimedInterfaces: readonly InterfaceName[],
): Verdict {
  const state = new Trace();
  let index = 0;
  try {
    if (!claimedInterfaces.every(isInterface)) {
      throw new Error("unknown interface version");
    }
    for (const fact of trace) {
      state.read(fact, claimedInterfaces);
      index += 1;
    }
    state.finish(claimedInterfaces);
    return { ok: true, unchecked: claimedInterfaces.filter((name) => name.includes("/")) };
  } catch (error) {
    return { ok: false, index, reason: String(error), counterexample: trace.slice(0, index + 1) };
  }
}

export { verifyInterfaceConformance };
