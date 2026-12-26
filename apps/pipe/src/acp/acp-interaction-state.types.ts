import type { Contributor, InputStatus, InteractionEvidence, TurnOutcome } from "./acp-interaction.types.ts";
import type { InteractionObserver } from "./acp-interaction-work.types.ts";
import type { TrackedTaskKind } from "./acp-task.types.ts";

/*
 * What the interaction trace holds while it runs (`acp-interaction.service.ts`): only what is open. An ended turn, a
 * settled input, a closed prompt or call, an ended task and a retired connection are let go of.
 */

interface OpenTurn {
  readonly id: string;
  readonly opener: string | null;
  openerEvidence: InteractionEvidence | undefined;
  readonly contributors: Contributor[];
  /** Inputs given into the turn after its opener, in the order given, that nothing has confirmed yet. */
  readonly unconfirmed: string[];
  /** The text drawn since the turn's last tool call or thrown-away attempt: its reply so far. */
  reply: string;
  /** What `agy`'s transcript recorded as the turn's reply step, since its last tool call. */
  replyStep: string | undefined;
  /** A previous step's text still missing at a steer read. Never discard it without a matching next step. */
  priorReplyTail?: string | undefined;
}

interface BoundGeneration {
  readonly generation: number;
  turn: OpenTurn | undefined;
  /** Inputs given to this connection before the turn they open or join began. */
  readonly waiting: string[];
  /** The connection was let go of while an input's turn was open on it, and the bridge has not said how that ended. */
  isReleased: boolean;
}

interface OpenInput {
  status: InputStatus;
  generation: number | undefined;
  /** The turn it is in, or for one given back, the turn it was given into. */
  turn: string | undefined;
}

interface OpenPrompt {
  readonly native: string;
  /** None for a question of the translator's own. */
  readonly generation: number | undefined;
  readonly turn: string | undefined;
}

/** What is open of one turn of a connection: a call it made, or for one that ended, what it used. */
interface OfTurn {
  readonly generation: number;
  readonly turn: string;
}

interface OpenTask {
  /** The connection that last listed it. */
  readonly generation: number;
  readonly work: TrackedTaskKind;
}

interface TraceState {
  readonly source: string;
  readonly observe: InteractionObserver | undefined;
  seq: number;
  generations: number;
  turns: number;
  /** Each connection held now, by the connection itself, so an old one's word finds nothing once it is let go of. */
  readonly bound: Map<object, BoundGeneration>;
  readonly inputs: Map<string, OpenInput>;
  readonly prompts: Map<string, OpenPrompt>;
  readonly calls: Map<string, OfTurn & { isCompacted?: true }>;
  readonly tasks: Map<string, OpenTask>;
  /** The turn last ended on each connection, until what it used is told. The connection may be gone by then. */
  readonly ended: WeakMap<object, OfTurn>;
}

/** What one turn's end says: whose it is, and how it ended. */
interface TurnEnding {
  /** The input whose turn it is; null for a turn `agy` began on its own. A turn of another opener is not ended. */
  readonly opener: string | null;
  readonly outcome: TurnOutcome;
  readonly stopReason: string | undefined;
  /** `agy` turned the opener away at the door, saying it never took it: the opener is dropped, not uncertain. */
  readonly isOpenerRefused?: boolean | undefined;
}

export type { BoundGeneration, OfTurn, OpenInput, OpenPrompt, OpenTask, OpenTurn, TraceState, TurnEnding };
