import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { TokenParts } from "@seatd/protocol/pipe-interfaces.types";

/**
 * Typed action payloads and protocol facts for the `seatd/agent-turn@1` managed interface.
 * Bridges seated agent harnesses (`acp`, `codex`, `claude-stream`, `agy`) onto the managed
 * action + journal correlation ledger while keeping raw launcher controls fenced off.
 */

type AgentTurnOutcome = "completed" | "cancelled" | "failed";

type AgentTurnActionKind = "prompt" | "steer" | "cancelTurn";

type AgentTurnActionClassification = AgentTurnActionKind | "launcher_control" | "unsupported";

interface AgentTurnPromptPayload {
  readonly brief: string;
  readonly context?: JsonObject;
  readonly expectedSchema?: JsonObject;
}

interface AgentTurnSteerPayload {
  readonly turnActionId: string;
  readonly guidance: string;
}

interface AgentTurnCancelPayload {
  readonly turnActionId: string;
  readonly reason?: string;
}

interface AgentTurnProvenance {
  readonly model?: string;
  readonly checkpoint?: string;
  readonly session?: string;
}

/** The tokens a turn used: its own, and those of the messages that joined it. */
interface AgentTurnUsage {
  readonly quantity: number;
  readonly unit: "tokens";
  readonly measurement: "tokens";
  readonly model?: string;
  readonly parts?: TokenParts;
}

interface AgentTurnStartedPayload {
  readonly id: string;
  readonly turnId: string;
  readonly generation: number;
  readonly model?: string;
  readonly checkpoint?: string;
  readonly session?: string;
}

interface AgentTurnToolPayload {
  readonly id: string;
  readonly turnId: string;
  readonly call: string;
  readonly tool: string;
  readonly status: "started" | "ok" | "error" | "lost";
  readonly summary?: string;
}

interface AgentTurnOutputPayload {
  readonly id: string;
  readonly turnId: string;
  readonly text: string;
  readonly kind: "text" | "thinking";
}

interface AgentTurnCompletedPayload {
  readonly id: string;
  readonly turnId: string;
  readonly outcome: AgentTurnOutcome;
  readonly lastSteer?: { readonly action: string; readonly actor: string };
  readonly generation: number;
  readonly model?: string;
  readonly checkpoint?: string;
  readonly session?: string;
  readonly result?: JsonObject;
  readonly summary?: string;
  readonly detail?: string;
  readonly usage?: AgentTurnUsage;
}

interface AgentTurnApplicationReceipt {
  readonly application: string;
  readonly outcome: AgentTurnOutcome;
  readonly lastSteer?: { readonly action: string; readonly actor: string };
  readonly turnId: string;
  readonly generation: number;
  readonly model?: string;
  readonly checkpoint?: string;
  readonly session?: string;
  readonly result?: JsonObject;
  readonly summary?: string;
  readonly detail?: string;
  readonly usage?: AgentTurnUsage;
}

interface AgentTurnApplicationPayload {
  readonly id: string;
  readonly receipt: AgentTurnApplicationReceipt;
}

export type {
  AgentTurnActionClassification,
  AgentTurnActionKind,
  AgentTurnApplicationPayload,
  AgentTurnApplicationReceipt,
  AgentTurnCancelPayload,
  AgentTurnCompletedPayload,
  AgentTurnOutcome,
  AgentTurnOutputPayload,
  AgentTurnPromptPayload,
  AgentTurnProvenance,
  AgentTurnStartedPayload,
  AgentTurnSteerPayload,
  AgentTurnToolPayload,
  AgentTurnUsage,
};
