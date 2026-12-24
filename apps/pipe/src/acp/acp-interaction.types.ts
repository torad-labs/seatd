import type { JsonRecord } from "./acp-json.types.ts";

/*
 * The interaction trace of one `seatd-pipe --agy` session (docs/pipe-interaction-identity.md): which input the session
 * took in, which turn of which `agy` connection it entered or joined, what each turn asked the person and how that
 * closed, and how each turn ended, with the reply assembled from that turn's own output. The bridge records what it
 * did and saw (`acp-interaction.service.ts`); nothing here is inferred from which input was sent last. The work a
 * turn does is in `acp-interaction-work.types.ts`.
 */

/**
 * What a fact rests on. `sent` says only that the bridge gave `agy` the input, which never proves it entered a turn;
 * `read` is `agy`'s transcript recording that it read that very input, matched by its text and not by order;
 * `protocol` is `agy`'s own word on its pipe or through a hook (the end of the input's turn, a call it asked about);
 * `transcript` is a step `agy` wrote to its transcript.
 */
type InteractionEvidence = "sent" | "read" | "protocol" | "transcript";

/** Who an input came from: the person in Desktop, an agent through the `seatd` inbox, or a peer's socket. */
type InputOrigin = "desktop" | "inbox" | "peer";

/**
 * Where an input is:
 * - `admitted`: the session took it in and has not given it to `agy`;
 * - `dispatched`: given to `agy` in a prompt, and not yet known to have entered a turn;
 * - `entered`: it opened its turn, on evidence;
 * - `absorbed`: it joined a turn another input or `agy` itself opened, on evidence;
 * - `requeued`: `agy` let go of it unread, or was lost before it did anything with it, and it waits to be given again;
 * - `withdrawn`: its sender took it back before `agy` took it;
 * - `dropped`: refused, by `agy` at the door, by a hook, or with no `agy` to give it to;
 * - `uncertain`: given to `agy` and neither confirmed nor refused before its turn or its connection ended.
 */
type InputStatus =
  | "admitted"
  | "dispatched"
  | "entered"
  | "absorbed"
  | "requeued"
  | "withdrawn"
  | "dropped"
  | "uncertain";

/**
 * How a turn ended. Only `succeeded` carries a reply. `incomplete` is a turn `agy` ended normally whose reply the
 * evidence does not agree on; `requeued` a turn whose opening input is given again as a later turn, as `agy` let go of
 * it unread or was lost before it did anything with it; `lost` and `replaced` a turn whose connection was lost or
 * replaced before it ended.
 */
type TurnOutcome = "succeeded" | "failed" | "interrupted" | "incomplete" | "requeued" | "lost" | "replaced";

/**
 * How a prompt closed: the person allowed or refused a call, or answered a question or declined to; it was withdrawn;
 * or its connection was lost.
 */
type PromptOutcome = "allowed" | "denied" | "answered" | "withdrawn" | "lost";

/**
 * What every fact carries: the session it is of, its place in the session's one order, and its connection. The trace
 * reads no clock, so it never moves the session's: whoever keeps a fact stamps when it was kept.
 */
interface FactHead {
  readonly source: string;
  /** Strictly increasing within the source, from 1. */
  readonly seq: number;
  /** Which of the session's `agy` connections the fact is of, counted from 1; none for one no connection holds. */
  readonly generation: number | undefined;
}

/** An input that took part in a turn, and what says it did. */
interface Contributor {
  readonly input: string;
  readonly evidence: InteractionEvidence;
}

/** A successful turn's final assistant text, exactly as drawn, and what it was assembled from. */
interface TurnReply {
  readonly text: string;
  /** `transcript` when `agy`'s transcript recorded the same text as its reply step; `protocol` from its pipe alone. */
  readonly evidence: "protocol" | "transcript";
}

interface GenerationFact extends FactHead {
  readonly kind: "generation";
  readonly status: "bound" | "retired";
  /** The connection's own name (`AgyConnection.generation`), when it has one. */
  readonly connection: string | undefined;
}

interface InputFact extends FactHead {
  readonly kind: "input";
  readonly input: string;
  readonly status: InputStatus;
  /** The turn the input entered, joined or was given into; none while it is in none. */
  readonly turn: string | undefined;
  readonly evidence: InteractionEvidence | undefined;
  /** On admission: who sent it, and whether its line named no id of its own, so the session gave it one. */
  readonly origin?: InputOrigin | undefined;
  readonly isAnonymous?: boolean | undefined;
  /** Why it was withdrawn, dropped or requeued. */
  readonly reason?: string | undefined;
  /** The local hook answered this input; the agent was not given it. */
  readonly hookReply?: {
    readonly text: string;
    readonly error?: string;
    readonly model: string;
    readonly window: number;
  };
  /** The original turn ran but its replacement never opened. */
  readonly failedAttempt?: { readonly durationMs: number; readonly model: string; readonly window: number };
}

interface TurnOpenedFact extends FactHead {
  readonly kind: "turn";
  readonly status: "opened";
  readonly turn: string;
  /** The input that opened it; null for a turn `agy` began on its own. */
  readonly opener: string | null;
}

interface TurnEndedFact extends FactHead {
  readonly kind: "turn";
  readonly status: "ended";
  readonly turn: string;
  readonly opener: string | null;
  /** What confirmed the opener entered; none when nothing did. */
  readonly openerEvidence: InteractionEvidence | undefined;
  /** The other inputs confirmed to have taken part, sealed at the end, in the order confirmed. */
  readonly contributors: readonly Contributor[];
  /** Inputs given into the turn that nothing confirmed or took back by its end. */
  readonly unconfirmed: readonly string[];
  readonly outcome: TurnOutcome;
  readonly stopReason: string | undefined;
  readonly reply: TurnReply | undefined;
}

/** What the person is asked. */
interface PromptAsked {
  /** The id Desktop is asked by: unique in the session. */
  readonly prompt: string;
  /** `agy`'s own request id, which a later connection may use again; the prompt's own for one the bridge asks. */
  readonly native: string;
  readonly ask: "permission" | "question";
  /** The call it is about, as the call's own fact names it. */
  readonly call: string;
  readonly tool: string;
  readonly title: string | undefined;
  /** What the call would run, or the questions: what an approval covers, exactly. */
  readonly input: JsonRecord;
}

interface PromptOpenedFact extends FactHead, PromptAsked {
  readonly kind: "prompt";
  readonly status: "opened";
  /** The turn open on the connection when `agy` asked; none between turns. */
  readonly turn: string | undefined;
}

interface PromptSettledFact extends FactHead {
  readonly kind: "prompt";
  readonly status: "settled";
  readonly prompt: string;
  readonly native: string;
  readonly turn: string | undefined;
  readonly outcome: PromptOutcome;
}

type InteractionFact =
  | GenerationFact
  | InputFact
  | TurnOpenedFact
  | TurnEndedFact
  | PromptOpenedFact
  | PromptSettledFact;

export type {
  Contributor,
  FactHead,
  GenerationFact,
  InputFact,
  InputOrigin,
  InputStatus,
  InteractionEvidence,
  InteractionFact,
  PromptAsked,
  PromptOpenedFact,
  PromptOutcome,
  PromptSettledFact,
  TurnEndedFact,
  TurnOpenedFact,
  TurnOutcome,
  TurnReply,
};
