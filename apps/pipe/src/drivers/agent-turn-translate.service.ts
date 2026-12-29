import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import {
  addTurnUsage,
  boundText,
  mapTurnOutcome,
  parseStructuredResult,
  nonEmptyString as stringValue,
  tokenPartsOf,
} from "./agent-turn.policy.ts";
import type {
  AgentTurnApplicationPayload,
  AgentTurnApplicationReceipt,
  AgentTurnCompletedPayload,
  AgentTurnOutputPayload,
  AgentTurnProvenance,
  AgentTurnStartedPayload,
  AgentTurnToolPayload,
  AgentTurnUsage,
} from "./agent-turn.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";

interface PendingPrompt {
  readonly actionId: string;
  readonly expectedSchema?: JsonObject;
}

interface ActiveTurn {
  readonly actionId: string;
  readonly turnId: string;
  readonly expectedSchema?: JsonObject;
  /** The facts that opened and ended it, one of which each usage of it names as a parent. */
  readonly bounds: Set<string>;
  readonly tools: Map<string, string>;
  lastSteer?: { readonly action: string; readonly actor: string };
  cancelActionId: string | undefined;
  cancelReason: string | undefined;
  usage?: AgentTurnUsage;
}

class AgentTurnTranslator {
  readonly catalog: AdapterCatalog;
  readonly initialProvenance: AgentTurnProvenance;
  generation = 0;
  evidence: Evidence | undefined;
  provenance: AgentTurnProvenance;
  pendingPrompt: PendingPrompt | undefined;
  activeTurn: ActiveTurn | undefined;

  constructor(catalog: AdapterCatalog, initialProvenance: AgentTurnProvenance) {
    this.catalog = catalog;
    this.initialProvenance = initialProvenance;
    this.provenance = { ...initialProvenance };
  }

  reset(generation: number, evidence: Evidence): void {
    this.generation = generation;
    this.evidence = evidence;
    this.provenance = { ...this.initialProvenance };
    this.pendingPrompt = undefined;
    this.activeTurn = undefined;
  }

  translate(innerFacts: readonly AdapterFact[]): AdapterFact[] {
    const out: AdapterFact[] = [];
    for (let index = 0; index < innerFacts.length; index += 1) {
      const fact = innerFacts[index];
      if (fact === undefined) {
        break;
      }
      if (fact.name === "usage") {
        this.recordUsage(fact);
      } else {
        if (fact.name === "turnEnded" && fact.payload.turn === this.activeTurn?.turnId) {
          this.collectEndUsage(fact.id, innerFacts.slice(index + 1));
        }
        out.push(...this.translateOne(fact));
      }
    }
    return out;
  }

  /** What a turn used may be told after its end, which its receipt is made at. */
  private collectEndUsage(end: string, later: readonly AdapterFact[]): void {
    this.activeTurn?.bounds.add(end);
    for (const fact of later) {
      if (fact.name === "usage" && fact.parents.includes(end)) {
        this.recordUsage(fact);
      }
    }
  }

  private translateOne(fact: AdapterFact): AdapterFact[] {
    const { evidence } = this;
    if (evidence === undefined) {
      return [];
    }
    if (fact.name === "session") {
      this.recordProvenance(fact.payload);
      if (Object.hasOwn(this.catalog.facts, "session")) {
        return [evidence.fact("session", fact.payload, { evidence: "protocol" })];
      }
      return [];
    }
    if (fact.name === "settings") {
      this.recordProvenance(fact.payload);
      return [];
    }
    return this.translateTurnFact(evidence, fact);
  }

  private translateTurnFact(evidence: Evidence, fact: AdapterFact): AdapterFact[] {
    if (fact.name === "turnOpened") {
      return this.onTurnOpened(evidence, fact);
    }
    if (fact.name === "toolStarted") {
      return this.onToolStarted(evidence, fact.payload);
    }
    if (fact.name === "toolEnded") {
      return this.onToolEnded(evidence, fact.payload);
    }
    if (fact.name === "said") {
      return this.onSaid(evidence, fact.payload);
    }
    if (fact.name === "turnEnded") {
      return this.onTurnEnded(evidence, fact.payload);
    }
    return [];
  }

  private recordProvenance(payload: Fields): void {
    const model = stringValue(payload.model) ?? this.provenance.model;
    const session = stringValue(payload.session) ?? this.provenance.session;
    const checkpoint = stringValue(payload.checkpoint) ?? session ?? this.provenance.checkpoint;
    this.provenance = {
      ...(model !== undefined && { model }),
      ...(checkpoint !== undefined && { checkpoint }),
      ...(session !== undefined && { session }),
    };
  }

  private recordUsage({ parents, payload }: AdapterFact): void {
    const model = stringValue(payload.model);
    if (model !== undefined) {
      this.provenance = { ...this.provenance, model };
    }
    const { activeTurn } = this;
    if (
      activeTurn === undefined ||
      !parents.some((parent) => activeTurn.bounds.has(parent)) ||
      payload.measurement !== "tokens" ||
      typeof payload.quantity !== "number"
    ) {
      return;
    }
    const parts = tokenPartsOf(payload.parts);
    activeTurn.usage = addTurnUsage(activeTurn.usage, {
      quantity: payload.quantity,
      unit: "tokens",
      measurement: "tokens",
      ...(model !== undefined && { model }),
      ...(parts !== undefined && { parts }),
    });
  }

  private onTurnOpened(evidence: Evidence, { id, payload }: AdapterFact): AdapterFact[] {
    const turnId = stringValue(payload.turn);
    const pending = this.pendingPrompt;
    if (turnId === undefined || pending === undefined || stringValue(payload.opener) !== pending.actionId) {
      return [];
    }
    this.pendingPrompt = undefined;
    this.activeTurn = {
      actionId: pending.actionId,
      turnId,
      ...(pending.expectedSchema !== undefined && { expectedSchema: pending.expectedSchema }),
      bounds: new Set([id]),
      tools: new Map(),
      cancelActionId: undefined,
      cancelReason: undefined,
    };
    const started: AgentTurnStartedPayload = {
      id: pending.actionId,
      turnId,
      generation: this.generation,
      ...this.provenance,
    };
    return [evidence.fact("turn.started", { ...started }, { evidence: "protocol" })];
  }

  private onToolStarted(evidence: Evidence, payload: Fields): AdapterFact[] {
    const { activeTurn } = this;
    const call = stringValue(payload.call);
    const tool = stringValue(payload.tool);
    if (activeTurn === undefined || call === undefined || tool === undefined) {
      return [];
    }
    activeTurn.tools.set(call, tool);
    const body: AgentTurnToolPayload = {
      id: activeTurn.actionId,
      turnId: activeTurn.turnId,
      call,
      tool,
      status: "started",
    };
    return [evidence.fact("turn.tool", { ...body }, { evidence: "protocol" })];
  }

  private onToolEnded(evidence: Evidence, payload: Fields): AdapterFact[] {
    const { activeTurn } = this;
    const call = stringValue(payload.call);
    const result = stringValue(payload.result);
    if (
      activeTurn === undefined ||
      call === undefined ||
      (result !== "ok" && result !== "error" && result !== "lost")
    ) {
      return [];
    }
    const tool = activeTurn.tools.get(call) ?? "unknown";
    activeTurn.tools.delete(call);
    const output = stringValue(payload.output);
    const body: AgentTurnToolPayload = {
      id: activeTurn.actionId,
      turnId: activeTurn.turnId,
      call,
      tool,
      status: result,
      ...(output !== undefined && { summary: boundText(output) }),
    };
    return [evidence.fact("turn.tool", { ...body }, { evidence: "protocol" })];
  }

  private onSaid(evidence: Evidence, payload: Fields): AdapterFact[] {
    const { activeTurn } = this;
    const text = stringValue(payload.text);
    if (activeTurn === undefined || text === undefined) {
      return [];
    }
    let kind: "text" | "thinking" = "text";
    if (payload.kind === "thinking") {
      kind = "thinking";
    }
    const body: AgentTurnOutputPayload = {
      id: activeTurn.actionId,
      turnId: activeTurn.turnId,
      text: boundText(text),
      kind,
    };
    return [evidence.fact("turn.output", { ...body }, { evidence: "protocol" })];
  }

  private onTurnEnded(evidence: Evidence, payload: Fields): AdapterFact[] {
    const { activeTurn } = this;
    if (activeTurn === undefined) {
      return [];
    }
    const turnId = stringValue(payload.turn);
    if (turnId !== undefined && turnId !== activeTurn.turnId) {
      return [];
    }
    let reply: string | null = null;
    if (typeof payload.reply === "string") {
      ({ reply } = payload);
    }
    const outcome = mapTurnOutcome(
      stringValue(payload.status) ?? "failed",
      activeTurn.cancelActionId !== undefined,
    );
    const detail = activeTurn.cancelReason ?? stringValue(payload.detail);
    const result = parseStructuredResult(reply, activeTurn.expectedSchema);
    let summary: string | undefined;
    if (reply !== null && reply.length > 0) {
      summary = boundText(reply);
    }
    const shared = {
      turnId: activeTurn.turnId,
      outcome,
      generation: this.generation,
      ...this.provenance,
      ...(activeTurn.lastSteer && { lastSteer: activeTurn.lastSteer }),
      ...(result !== undefined && { result }),
      ...(summary !== undefined && { summary }),
      ...(detail !== undefined && { detail }),
      ...(activeTurn.usage !== undefined && { usage: activeTurn.usage }),
    };
    const completed: AgentTurnCompletedPayload = { id: activeTurn.actionId, ...shared };
    const receipt: AgentTurnApplicationReceipt = { application: activeTurn.turnId, ...shared };
    this.activeTurn = undefined;
    const completedFact = evidence.fact("turn.completed", { ...completed }, { evidence: "protocol" });
    const application: AgentTurnApplicationPayload = { id: completed.id, receipt };
    const applicationFact = evidence.fact(
      "application",
      { ...application },
      { parents: [completedFact.id], evidence: "protocol" },
    );
    return [completedFact, applicationFact];
  }
}

export type { ActiveTurn, PendingPrompt };
export { AgentTurnTranslator };
