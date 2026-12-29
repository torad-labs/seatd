import fc from "fast-check";
import recorded from "../../../../fixtures/desktop-cli-protocol/desktop-requests.json" with { type: "json" };
import { SESSION_UPDATES } from "./_acp-agent-surface-rows.ts";
import { PROMPT_ENDS, type PromptEnd } from "./_acp-model-answers.ts";
import {
  type LaunchFlags,
  LEVELS,
  type Level,
  MODEL_TICK_MS,
  MODEL_WAIT_MS,
  OFFERED_MODELS,
  UNOFFERED_MODEL,
} from "./_acp-model-config.ts";
import type { AgentAskKind } from "./_acp-model-trace.ts";

/*
 * The operations the session model draws from, each something Desktop or `agy` can do at any moment of a session:
 * Desktop's control requests (every one the installed Desktop can send, and a line naming one no Desktop sends), time
 * passing by a tick or the model's wait, a
 * request sent again under an id it already used, the launcher's drain with and without leave to interrupt, messages,
 * one sent "later", which waits unsteered for the running turn's end, withdrawing one and Send now on one, answers to
 * question cards, junk lines, interrupts and closing its input; the model picker's requests (a model the roster
 * offers or one it does not, a thinking level, which the model then holding may not offer, and a read of the
 * settings); `agy`'s updates of every kind, what it asks, waiting on an ask no more, ending the turn it is in, the
 * translator reading what `agy` told, `agy` reading a prompt it took (its transcript's step, whole or cut short),
 * exiting on its own, failing to start when the session next starts it, and being slow to answer an open. Each run
 * also draws what Desktop launched the session with: a model the roster offers or not, and no effort or one the model
 * may not offer.
 */

/** Every request the installed Desktop can send (`desktop-requests.json`). */
const DESKTOP_SUBTYPES: readonly string[] = [...recorded.requests, ...recorded.named_by_variable_requests];
/** A name no Desktop sends: the line carrying it is broken input. */
const INVENTED_SUBTYPE = "future_desktop_control";
/** Every mode Desktop can set; each changes what the translator asks Desktop and what it drops when switched. */
const MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"] as const;
const AGENT_ASKS: readonly AgentAskKind[] = ["leave", "question"];

type ModelOp =
  | { readonly kind: "initialize" }
  | { readonly kind: "control"; readonly subtype: string }
  /** The launcher asks whether the session has drained (`translator-drain.policy.ts`), as a model switch does. */
  | { readonly kind: "drain"; readonly canInterrupt: boolean }
  /** Desktop sends a request it sent before again, under the same id. */
  | { readonly kind: "control_again"; readonly pick: number }
  | { readonly kind: "mode"; readonly mode: string }
  /** The model picker: a model the roster offers (`pick` chooses which) or one it does not. */
  | { readonly kind: "set_model"; readonly isOffered: boolean; readonly pick: number }
  /**
   * The effort picker, as `apply_flag_settings`: with the session's Ultracode setting beside `effortLevel`, as Desktop
   * pushes it, or with `effortLevel` alone.
   */
  | { readonly kind: "effort"; readonly level: Level; readonly ultracode?: boolean | undefined }
  | { readonly kind: "get_settings" }
  /**
   * Desktop sends a message: at its default priority, which joins a running turn, or "later", which waits for its
   * end.
   */
  | { readonly kind: "user"; readonly priority?: "later" }
  /** Desktop withdraws a message it sent, picked from those it sent, as Desktop's cancel button does. */
  | { readonly kind: "cancel_message"; readonly pick: number }
  /** Desktop's Send now on a message it sent, `pick` counting back from the latest (`update_queued_message`). */
  | { readonly kind: "send_now"; readonly pick: number }
  | { readonly kind: "answer"; readonly pick: number; readonly isAllowed: boolean }
  | { readonly kind: "answer_unknown" }
  | { readonly kind: "unknown_type" }
  | { readonly kind: "malformed" }
  | { readonly kind: "interrupt" }
  | { readonly kind: "close_input" }
  /** Time passes: a tick too short for any wait to be due, or the model's wait. */
  | { readonly kind: "advance"; readonly milliseconds: number }
  | { readonly kind: "update"; readonly update: string }
  | {
      readonly kind: "ask";
      readonly ask: AgentAskKind;
      /** Told but not read yet: `agy` waits on it now, and the translator reads it with the next it reads. */
      readonly isUnread?: boolean;
    }
  /** `agy` waits no more on something it asked that no one answered yet, `pick` choosing which. */
  | { readonly kind: "withdraw"; readonly pick: number }
  /** `agy` ends the turn it is in, and the translator reads all it told before. */
  | { readonly kind: "finish"; readonly end: PromptEnd }
  /** The translator reads what `agy` told and it has not read yet, the answer to a slow open among it. */
  | { readonly kind: "deliver" }
  /**
   * `agy` reads the next prompt it took, its transcript showing the read whole or cut short (`_acp-model-reads.ts`).
   */
  | { readonly kind: "read"; readonly isCut: boolean }
  /** `agy` exits on its own. */
  | { readonly kind: "exit" }
  /** From now on, each time the session starts `agy` it starts, or fails to, as with a binary gone missing. */
  | { readonly kind: "start"; readonly canStart: boolean }
  /** From now on, `agy` answers an open at once, or only once the model delivers it. */
  | { readonly kind: "slow_open"; readonly isSlow: boolean };

/* Operations the named sequences are written with (`REGRESSIONS`, `_acp-session-model-regressions.ts`). */

const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
/** `agy` holds its opens and changes of settings until delivered. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const EXIT: ModelOp = { kind: "exit" };
const STOP: ModelOp = { kind: "interrupt" };
/** Send now on the latest message. */
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };
const TO_UNOFFERED: ModelOp = { kind: "set_model", isOffered: false, pick: 0 };
const ASK: ModelOp = { kind: "ask", ask: "leave", isUnread: false };
const UNREAD_ASK: ModelOp = { kind: "ask", ask: "leave", isUnread: true };

/** Messages, answers and agent work make a session's middle, so they come up most. */
const OFTEN = 4;
const SOMETIMES = 2;

function plain<K extends ModelOp["kind"]>(kind: K): fc.Arbitrary<{ readonly kind: K }> {
  return fc.constant({ kind });
}

const modelOpArb: fc.Arbitrary<ModelOp> = fc.oneof(
  { weight: SOMETIMES, arbitrary: plain("initialize") },
  {
    weight: OFTEN,
    arbitrary: fc.record({
      kind: fc.constant("control" as const),
      subtype: fc.constantFrom(...DESKTOP_SUBTYPES),
    }),
  },
  // A broken line is one among Desktop's many names, so it gets a draw of its own.
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("control" as const), subtype: fc.constant(INVENTED_SUBTYPE) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("drain" as const), canInterrupt: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("control_again" as const), pick: fc.nat() }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("mode" as const), mode: fc.constantFrom(...MODES) }),
  },
  {
    weight: SOMETIMES,
    arbitrary: fc.record({
      kind: fc.constant("set_model" as const),
      isOffered: fc.boolean(),
      pick: fc.nat(),
    }),
  },
  {
    weight: SOMETIMES,
    arbitrary: fc.record({
      kind: fc.constant("effort" as const),
      level: fc.constantFrom(...LEVELS),
      ultracode: fc.option(fc.boolean(), { nil: undefined }),
    }),
  },
  { weight: 1, arbitrary: plain("get_settings") },
  { weight: OFTEN, arbitrary: plain("user") },
  { weight: 1, arbitrary: fc.constant({ kind: "user" as const, priority: "later" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel_message" as const), pick: fc.nat() }) },
  { weight: SOMETIMES, arbitrary: fc.record({ kind: fc.constant("send_now" as const), pick: fc.nat() }) },
  {
    weight: OFTEN,
    arbitrary: fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), isAllowed: fc.boolean() }),
  },
  { weight: 1, arbitrary: plain("answer_unknown") },
  { weight: 1, arbitrary: plain("unknown_type") },
  { weight: 1, arbitrary: plain("malformed") },
  { weight: SOMETIMES, arbitrary: plain("interrupt") },
  { weight: 1, arbitrary: plain("close_input") },
  {
    weight: SOMETIMES,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      milliseconds: fc.constantFrom(MODEL_TICK_MS, MODEL_WAIT_MS),
    }),
  },
  {
    weight: OFTEN,
    arbitrary: fc.record({
      kind: fc.constant("update" as const),
      update: fc.constantFrom(...SESSION_UPDATES.keys()),
    }),
  },
  {
    weight: OFTEN,
    arbitrary: fc.record({
      kind: fc.constant("ask" as const),
      ask: fc.constantFrom(...AGENT_ASKS),
      isUnread: fc.oneof(
        { weight: OFTEN, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) },
      ),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("withdraw" as const), pick: fc.nat() }) },
  {
    weight: OFTEN,
    arbitrary: fc.record({ kind: fc.constant("finish" as const), end: fc.constantFrom(...PROMPT_ENDS) }),
  },
  { weight: SOMETIMES, arbitrary: plain("deliver") },
  {
    weight: OFTEN,
    arbitrary: fc.record({
      kind: fc.constant("read" as const),
      isCut: fc.oneof(
        { weight: OFTEN, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) },
      ),
    }),
  },
  { weight: 1, arbitrary: plain("exit") },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("start" as const), canStart: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("slow_open" as const), isSlow: fc.boolean() }) },
);

/** A model the roster does not offer is rare at launch, as one withdrawn since Desktop listed it. */
const launchFlagsArb: fc.Arbitrary<LaunchFlags> = fc.record({
  model: fc.oneof(
    { weight: OFTEN, arbitrary: fc.constantFrom(...OFFERED_MODELS.map((model) => model.desktop)) },
    { weight: 1, arbitrary: fc.constant(UNOFFERED_MODEL) },
  ),
  effort: fc.oneof(
    { weight: SOMETIMES, arbitrary: fc.constant(undefined) },
    { weight: SOMETIMES, arbitrary: fc.constantFrom(...LEVELS) },
  ),
});

export type { ModelOp };
export {
  ASK,
  DELIVER,
  END_TURN,
  EXIT,
  LATER,
  launchFlagsArb,
  MODES,
  modelOpArb,
  SEND_NOW,
  SLOW_OPEN,
  STOP,
  TO_UNOFFERED,
  UNREAD_ASK,
  USER,
};
