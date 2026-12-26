import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AdapterCatalog, AdapterFact, Fields, TokenParts } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { boundText, mapTurnOutcome, parseStructuredResult } from "./agent-turn.policy.ts";
import type {
  AgentTurnApplicationReceipt,
  AgentTurnCompletedPayload,
  AgentTurnProvenance,
  AgentTurnStartedPayload,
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
  readonly tools: Map<string, string>;
  cancelActionId?: string;
  cancelReason?: string;
  usage?: AgentTurnUsage;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function tokenPartsOf(value: unknown): TokenParts | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { input, output, cacheRead, cacheWritten } = value;
  if (
    typeof input === "number" &&
    typeof output === "number" &&
    typeof cacheRead === "number" &&
    typeof cacheWritten === "number"
  ) {
    return { input, output, cacheRead, cacheWritten };
  }
  return undefined;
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
    for (const fact of innerFacts) {
      if (fact.name === "usage") {
        this.recordUsage(fact.payload);
      }
    }
    const out: AdapterFact[] = [];
    for (const fact of innerFacts) {
      if (fact.name !== "usage") {
        out.push(...this.translateOne(fact));
      }
    }
    return out;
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
      return this.onTurnOpened(evidence, fact.payload);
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

  private recordUsage(payload: Fields): void {
    const model = stringValue(payload.model);
    if (model !== undefined) {
      this.provenance = { ...this.provenance, model };
    }
    if (
      this.activeTurn !== undefined &&
      typeof payload.quantity === "number" &&
      typeof payload.unit === "string" &&
      typeof payload.measurement === "string"
    ) {
      const parts = tokenPartsOf(payload.parts);
      this.activeTurn.usage = {
        quantity: payload.quantity,
        unit: payload.unit,
        measurement: payload.measurement,
        ...(model !== undefined && { model }),
        ...(parts !== undefined && { parts }),
      };
    }
  }

  private onTurnOpened(evidence: Evidence, payload: Fields): AdapterFact[] {
    const turnId = stringValue(payload.turn);
    const pending = this.pendingPrompt;
    if (turnId === undefined || pending === undefined) {
      return [];
    }
    const opener = stringValue(payload.opener);
    if (opener !== undefined && opener !== pending.actionId) {
      return [];
    }
    this.pendingPrompt = undefined;
    this.activeTurn = {
      actionId: pending.actionId,
      turnId,
      ...(pending.expectedSchema !== undefined && { expectedSchema: pending.expectedSchema }),
      tools: new Map(),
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
    return [
      evidence.fact(
        "turn.tool",
        { id: activeTurn.actionId, turnId: activeTurn.turnId, call, tool, status: "started" },
        { evidence: "protocol" },
      ),
    ];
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
    return [
      evidence.fact(
        "turn.tool",
        {
          id: activeTurn.actionId,
          turnId: activeTurn.turnId,
          call,
          tool,
          status: result,
          ...(output !== undefined && { summary: boundText(output) }),
        },
        { evidence: "protocol" },
      ),
    ];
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
    return [
      evidence.fact(
        "turn.output",
        { id: activeTurn.actionId, turnId: activeTurn.turnId, text: boundText(text), kind },
        { evidence: "protocol" },
      ),
    ];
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
      ...(result !== undefined && { result }),
      ...(summary !== undefined && { summary }),
      ...(detail !== undefined && { detail }),
      ...(activeTurn.usage !== undefined && { usage: activeTurn.usage }),
    };
    const completed: AgentTurnCompletedPayload = { id: activeTurn.actionId, ...shared };
    const receipt: AgentTurnApplicationReceipt = { application: activeTurn.turnId, ...shared };
    this.activeTurn = undefined;
    const completedFact = evidence.fact("turn.completed", { ...completed }, { evidence: "protocol" });
    const applicationFact = evidence.fact(
      "application",
      { id: completed.id, receipt },
      { parents: [completedFact.id], evidence: "protocol" },
    );
    return [completedFact, applicationFact];
  }
}

export type { ActiveTurn, PendingPrompt };
export { AgentTurnTranslator };
