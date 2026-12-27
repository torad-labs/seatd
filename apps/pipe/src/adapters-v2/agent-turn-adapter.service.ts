import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { RpcAdapter } from "./acp/rpc-adapter.service.ts";
import {
  agentTurnCatalogOf,
  classifyAgentTurnAction,
  formatPromptText,
  parseCancelTurnPayload,
  parsePromptPayload,
  parseSteerPayload,
} from "./agent-turn.policy.ts";
import { AgentTurnTranslator } from "./agent-turn-translate.service.ts";
import type { PipeAdapter, PipeDriver, PipeObserver } from "./pipe-adapter.port.ts";
import { accepted, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import { Evidence } from "./pipe-evidence.service.ts";

interface AgentTurnAdapterOptions {
  readonly model?: string;
  readonly checkpoint?: string;
  readonly session?: string;
}

type RpcProcessFact = Parameters<RpcAdapter["process"]>[1];

function asRpc(adapter: PipeAdapter): adapter is RpcAdapter {
  return "process" in adapter && typeof adapter.process === "function";
}

class AgentTurnBridge implements PipeDriver, PipeObserver {
  readonly inner: PipeAdapter;
  readonly catalog: AdapterCatalog;
  readonly translator: AgentTurnTranslator;
  readonly usedPromptIds = new Set<string>();

  constructor(inner: PipeAdapter, options: AgentTurnAdapterOptions = {}) {
    this.inner = inner;
    this.catalog = agentTurnCatalogOf(inner.catalog);
    this.translator = new AgentTurnTranslator(this.catalog, {
      ...(options.model !== undefined && { model: options.model }),
      ...(options.checkpoint !== undefined && { checkpoint: options.checkpoint }),
      ...(options.session !== undefined && { session: options.session }),
    });
  }

  async initialize(generation: number): Promise<DriverResult> {
    const result = await this.inner.driver.initialize(generation);
    if (result.outcome === "refused") {
      return result;
    }
    this.translator.reset(generation, new Evidence(generation, this.catalog));
    return this.translateResult(result);
  }

  async replace(generation: number): Promise<DriverResult> {
    const result = await this.inner.driver.replace(generation);
    if (result.outcome === "refused") {
      return result;
    }
    const translated = this.translateResult(result);
    this.translator.reset(generation, new Evidence(generation, this.catalog));
    return translated;
  }

  async close(): Promise<void> {
    this.translator.pendingPrompt = undefined;
    this.translator.activeTurn = undefined;
    await this.inner.driver.close();
  }

  async act(action: DriverAction): Promise<DriverResult> {
    if (this.translator.evidence === undefined || action.generation !== this.translator.generation) {
      return refused("action outside active generation");
    }
    if (action.name === "drain" && Object.hasOwn(this.catalog.actions, "drain")) {
      return this.translateResult(await this.inner.driver.act(action));
    }
    const classification = classifyAgentTurnAction(action.name);
    if (classification === "launcher_control") {
      return refused("launcher control action forbidden on agent-turn interface");
    }
    if (classification === "unsupported") {
      return refused("action outside agent-turn interface");
    }
    if (classification === "prompt") {
      return await this.actPrompt(action);
    }
    if (classification === "steer") {
      return await this.actSteer(action);
    }
    return await this.actCancelTurn(action);
  }

  private async actPrompt(action: DriverAction): Promise<DriverResult> {
    const parsed = parsePromptPayload(action.payload);
    if (parsed === undefined) {
      return refused("invalid prompt payload");
    }
    if (this.usedPromptIds.has(action.id)) {
      return refused("duplicate prompt action id");
    }
    if (this.translator.pendingPrompt !== undefined || this.translator.activeTurn !== undefined) {
      return refused("another agent turn is already in flight");
    }
    this.translator.pendingPrompt = {
      actionId: action.id,
      ...(parsed.expectedSchema !== undefined && { expectedSchema: parsed.expectedSchema }),
    };
    const result = await this.inner.driver.act({
      ...action,
      name: "input",
      payload: { text: formatPromptText(parsed) },
    });
    if (result.outcome === "refused") {
      this.translator.pendingPrompt = undefined;
      return result;
    }
    this.usedPromptIds.add(action.id);
    return this.translateResult(result);
  }

  private async actSteer(action: DriverAction): Promise<DriverResult> {
    const parsed = parseSteerPayload(action.payload);
    if (parsed === undefined) {
      return refused("invalid steer payload");
    }
    const { activeTurn } = this.translator;
    if (activeTurn === undefined || activeTurn.actionId !== parsed.turnActionId) {
      return refused("stale or mismatched turnActionId");
    }
    const inputSchema = new Map(Object.entries(this.inner.catalog.actions)).get("input");
    if (inputSchema?.properties === undefined || !Object.hasOwn(inputSchema.properties, "turn")) {
      return refused("adapter does not support in-turn steering");
    }
    const payload: Fields = { text: parsed.guidance, turn: activeTurn.turnId };
    const result = await this.inner.driver.act({ ...action, name: "input", payload });
    if (result.outcome === "refused") {
      return result;
    }
    activeTurn.lastSteer = { action: action.id, actor: action.deliveredBy ?? action.actor };
    return this.translateResult(result);
  }

  private async actCancelTurn(action: DriverAction): Promise<DriverResult> {
    const parsed = parseCancelTurnPayload(action.payload);
    if (parsed === undefined) {
      return refused("invalid cancelTurn payload");
    }
    const { activeTurn } = this.translator;
    if (activeTurn === undefined || activeTurn.actionId !== parsed.turnActionId) {
      return refused("stale or mismatched turnActionId");
    }
    const priorCancelId = activeTurn.cancelActionId;
    const priorCancelReason = activeTurn.cancelReason;
    activeTurn.cancelActionId = action.id;
    if (parsed.reason !== undefined) {
      activeTurn.cancelReason = parsed.reason;
    }
    const result = await this.inner.driver.act({
      ...action,
      name: "interrupt",
      payload: { turn: activeTurn.turnId },
    });
    if (result.outcome === "refused") {
      activeTurn.cancelActionId = priorCancelId;
      activeTurn.cancelReason = priorCancelReason;
      return result;
    }
    return this.translateResult(result);
  }

  async receive(output: ProgramOutput): Promise<DriverResult> {
    return this.translateResult(await this.inner.driver.receive(output));
  }

  async observe(output: ProgramOutput): Promise<readonly AdapterFact[]> {
    const observed = await Promise.all(this.inner.observers.map((observer) => observer.observe(output)));
    return this.translator.translate(observed.flat());
  }

  translateResult(result: DriverResult): DriverResult {
    if (result.outcome === "refused") {
      return result;
    }
    const facts = this.translator.translate(result.facts);
    return {
      ...accepted(result.input, facts),
      outcome: result.outcome,
      ...(result.unread !== undefined && { unread: result.unread }),
    };
  }
}

type AgentTurnAdapter = PipeAdapter & {
  process?(generation: number, fact: RpcProcessFact): readonly AdapterFact[];
};

function createAgentTurnAdapter(inner: PipeAdapter, options: AgentTurnAdapterOptions = {}): AgentTurnAdapter {
  if (!isName(inner.catalog.adapter)) {
    throw new Error("agent-turn adapter requires a named inner adapter");
  }
  const bridge = new AgentTurnBridge(inner, options);
  const adapter: AgentTurnAdapter = {
    catalog: bridge.catalog,
    driver: bridge,
    observers: [bridge],
  };
  if (asRpc(inner)) {
    return {
      ...adapter,
      process(generation: number, fact: RpcProcessFact): readonly AdapterFact[] {
        return bridge.translator.translate(inner.process(generation, fact));
      },
    };
  }
  return adapter;
}

export type { AgentTurnAdapter, AgentTurnAdapterOptions };
export { createAgentTurnAdapter };
