import fc from "fast-check";
import { SESSION_UPDATES } from "./_acp-agent-surface-rows.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * What the quiet model (`_acp-session-quiet-model.ts`) draws from: the session model's operations that bear on where
 * a turn ends and what Desktop is told (messages, every kind of ACP update, cards and their answers, `agy` ending its
 * prompt, done or stopped, Desktop saying a message waits or no longer does, a Stop, `agy` exiting, a change of permission mode, the
 * launcher's drain, Desktop closing its input mid-run, `agy` withdrawing a question), a start-session approval `agy`
 * asks through Desktop's `ccd_session` server, hangs up or leaves to time out, and `agy`'s transcript: it reads its prompts, works a step with a command and its result, or
 * replies with what ACP streamed of the reply; message chunks of a few words, so a reply often begins as the one before
 * it began and two turns may say the same; ACP's lagging copy of a person's reply the transcript wrote first; and time
 * passing with nothing said.
 */

/** Every mode Desktop can set (`_acp-session-model-ops.ts` draws the same). */
const MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"] as const;
const CARD_METHODS = ["session/request_permission", "elicitation/create"] as const;
/** How `agy` ends its prompt here: done, or stopped as a Stop asks. */
const PROMPT_ENDS = ["end_turn", "cancelled"] as const;
/** What a session's middle is mostly made of. */
const OFTEN = 24;
const SOMETIMES = 12;
const NOW_AND_THEN = 6;
/** What ends or changes a whole session (a Stop, an exit, a close, a mode), so a run still has a middle. */
const RARELY = 1;

type QuietOp =
  | ModelOp
  /** `agy`'s transcript records that it read every prompt it was given and had not read yet. */
  | { readonly kind: "read" }
  /** `agy`'s transcript records a step that runs a command, and the command's result. */
  | { readonly kind: "work" }
  /** `agy`'s transcript records its reply: a step with no call. */
  | { readonly kind: "reply" }
  /**
   * ACP streams, late, the reply of a person's turn that `agy`'s transcript wrote in its own words before ACP said any
   * of it, once that turn ended at it and nothing else came since.
   */
  | { readonly kind: "echo" }
  /** `agy` streams a message chunk of one of a few words (`QUIET_WORDS`), which other chunks share. */
  | { readonly kind: "say"; readonly word: number }
  /** `agy` calls `start_session` on Desktop's `ccd_session` server through the SDK bridge, which asks Desktop. */
  | { readonly kind: "start_session" }
  /** `agy` hangs up a `start_session` call still waiting for Desktop's answer, which aborts its card. */
  | { readonly kind: "hang_up" }
  /** Nothing arrives for as long as a card of the translator's own waits for its answer, so an open one times out. */
  | { readonly kind: "outwait" }
  /** Desktop says a person's message waits, or no longer does. */
  | { readonly kind: "waiting"; readonly isWaiting: boolean }
  /** Nothing arrives on either channel for two settle waits. */
  | { readonly kind: "quiet" };

function plain<K extends QuietOp["kind"]>(kind: K): fc.Arbitrary<{ readonly kind: K }> {
  return fc.constant({ kind });
}

const quietOpArb: fc.Arbitrary<QuietOp> = fc.oneof(
  { weight: OFTEN, arbitrary: plain("user") },
  { weight: SOMETIMES, arbitrary: fc.constant({ kind: "user" as const, priority: "later" as const }) },
  {
    weight: OFTEN,
    arbitrary: fc.record({
      kind: fc.constant("update" as const),
      update: fc.constantFrom(...SESSION_UPDATES.keys()),
    }),
  },
  {
    weight: NOW_AND_THEN,
    arbitrary: fc.record({
      kind: fc.constant("ask" as const),
      method: fc.constantFrom(...CARD_METHODS),
      isIdReused: fc.constant(false),
    }),
  },
  {
    weight: SOMETIMES,
    arbitrary: fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), isAllowed: fc.boolean() }),
  },
  {
    weight: NOW_AND_THEN,
    arbitrary: fc.record({ kind: fc.constant("finish" as const), end: fc.constantFrom(...PROMPT_ENDS) }),
  },
  { weight: NOW_AND_THEN, arbitrary: plain("deliver") },
  { weight: OFTEN, arbitrary: plain("read") },
  { weight: SOMETIMES, arbitrary: plain("work") },
  { weight: OFTEN, arbitrary: plain("reply") },
  { weight: OFTEN, arbitrary: fc.record({ kind: fc.constant("say" as const), word: fc.nat() }) },
  { weight: NOW_AND_THEN, arbitrary: plain("echo") },
  {
    weight: NOW_AND_THEN,
    arbitrary: fc.record({ kind: fc.constant("waiting" as const), isWaiting: fc.boolean() }),
  },
  { weight: OFTEN, arbitrary: plain("quiet") },
  { weight: RARELY, arbitrary: plain("interrupt") },
  {
    weight: RARELY,
    arbitrary: fc.record({ kind: fc.constant("exit" as const), isPromptFirst: fc.boolean() }),
  },
  {
    weight: RARELY,
    arbitrary: fc.record({ kind: fc.constant("mode" as const), mode: fc.constantFrom(...MODES) }),
  },
  { weight: RARELY, arbitrary: plain("start_session") },
  { weight: RARELY, arbitrary: plain("hang_up") },
  { weight: RARELY, arbitrary: plain("outwait") },
  { weight: RARELY, arbitrary: fc.record({ kind: fc.constant("withdraw" as const), pick: fc.nat() }) },
  {
    weight: RARELY,
    arbitrary: fc.record({ kind: fc.constant("drain" as const), canInterrupt: fc.boolean() }),
  },
  { weight: RARELY, arbitrary: plain("close_input") },
);

/**
 * A settling ending: close up to three cards left open, finish a prompt still running so a Stop is answered, send a
 * person's message, have `agy` read it, record its reply, and wait two settle waits. It adds no operation the draw
 * lacks: each is one the model already draws, ordered so the turn's-end invariant is reached often.
 */
const QUIET_TAIL: readonly QuietOp[] = [
  { kind: "answer", pick: 0, isAllowed: true },
  { kind: "answer", pick: 0, isAllowed: true },
  { kind: "answer", pick: 0, isAllowed: true },
  { kind: "finish", end: "end_turn" },
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
];

/** How the drawn ops pick the one session in `DRAWN_ENDING_PERIOD` that keeps its drawn ending. */
const HASH_BASE = 31;
const DRAWN_ENDING_PERIOD = 4;

/** The text of `op` the hash reads: its kind, and the update's name for an update. */
function opName(op: QuietOp): string {
  if (op.kind === "update") {
    return `${op.kind} ${op.update}`;
  }
  return op.kind;
}

/**
 * Whether a drawn session keeps its drawn ending: chosen deterministically from the op kinds, about one in four of
 * the draws that fit the ending, so the same draw always gives the same session and drawing the ops still consumes
 * the same random numbers as before.
 */
function isLeftAsDrawn(ops: readonly QuietOp[]): boolean {
  let hash = 0;
  for (const op of ops) {
    for (const character of opName(op)) {
      const code = character.codePointAt(0) ?? 0;
      hash = (hash * HASH_BASE + code) % DRAWN_ENDING_PERIOD;
    }
  }
  return hash === 0;
}

/** The drawn session, with the settling ending appended when it has room and is not one left as drawn. */
function settledSession(ops: readonly QuietOp[], maxLength: number): QuietOp[] {
  if (ops.length + QUIET_TAIL.length > maxLength || isLeftAsDrawn(ops)) {
    return [...ops];
  }
  return [...ops, ...QUIET_TAIL];
}

/**
 * A session the quiet model draws: up to `maxLength` operations as drawn, and for most that leave room, the settling
 * ending, so quiescence is reached by design instead of by drawing more; about one in four of those with room, chosen
 * from the op kinds (and every one too long to fit the ending), keeps its drawn ending so the end-of-run checks still
 * meet arbitrary states. The drawn operations and their distribution are the same as before.
 */
function quietSessionArb(maxLength: number): fc.Arbitrary<QuietOp[]> {
  return fc
    .array(quietOpArb, { maxLength, size: "max" })
    .map((ops): QuietOp[] => settledSession(ops, maxLength));
}

export type { QuietOp };
export { quietSessionArb };
