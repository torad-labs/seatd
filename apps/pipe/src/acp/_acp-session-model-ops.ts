import fc from "fast-check";
import contract from "../../../../fixtures/desktop-cli-protocol/protocol-contract.json" with { type: "json" };
import { SESSION_UPDATES } from "./_acp-agent-surface-rows.ts";

/*
 * The operations the session model draws from, each something Desktop or `agy` can do at any moment of a session:
 * Desktop's control requests (every subtype the contract lists, those only the translator names, and one nobody
 * does), a request sent again under an id it already used, the launcher's drain with and without leave to interrupt,
 * messages, answers to question cards, junk lines, interrupts and closing its input; `agy`'s updates of every kind,
 * its requests (some under an id it already used), ending the prompt it runs, the translator reading what `agy` wrote,
 * exiting on its own, and failing to start when the session next starts it.
 */

/** Control subtypes the translator handles by name though the Desktop contract does not list them. */
const CODE_SUBTYPES = ["host_sleep_notice", "set_mcp_servers", "start_shell_task"];
const INVENTED_SUBTYPE = "future_desktop_control";
/** Every mode Desktop can set; each changes what the translator asks Desktop and what it drops when switched. */
const MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"] as const;
/**
 * How `agy` can end the prompt it runs: done, stopped after a cancel, or failed with no word either way. Its refusals
 * at the door come from its state when a prompt arrives (`_acp-model-launch.ts`), not from an operation.
 */
const PROMPT_ENDS = ["end_turn", "cancelled", "failed"] as const;
type PromptEnd = (typeof PROMPT_ENDS)[number];
const AGENT_REQUESTS = ["session/request_permission", "elicitation/create", "fs/read_text_file"] as const;
type AgentRequestMethod = (typeof AGENT_REQUESTS)[number];

type ModelOp =
  | { readonly kind: "initialize" }
  | { readonly kind: "control"; readonly subtype: string }
  /** The launcher asks whether the session has drained (`translator-drain.policy.ts`), as a model switch does. */
  | { readonly kind: "drain"; readonly canInterrupt: boolean }
  /** Desktop sends a request it sent before again, under the same id. */
  | { readonly kind: "control_again"; readonly pick: number }
  | { readonly kind: "mode"; readonly mode: string }
  | { readonly kind: "user" }
  /** Desktop withdraws a message it sent, picked from those it sent, as Desktop's cancel button does. */
  | { readonly kind: "cancel_message"; readonly pick: number }
  | { readonly kind: "answer"; readonly pick: number; readonly isAllowed: boolean }
  | { readonly kind: "answer_unknown" }
  | { readonly kind: "unknown_type" }
  | { readonly kind: "malformed" }
  | { readonly kind: "interrupt" }
  | { readonly kind: "close_input" }
  | { readonly kind: "update"; readonly update: string }
  /** `agy` asks, under a new id or the one its previous request used. */
  | { readonly kind: "ask"; readonly method: AgentRequestMethod; readonly isIdReused: boolean }
  /** `agy` ends the prompt it is running, and the translator reads every answer written before it. */
  | { readonly kind: "finish"; readonly end: PromptEnd }
  /** The translator reads the answers `agy` wrote and it has not read yet: refusals at the door and steered-into prompts. */
  | { readonly kind: "deliver" }
  | { readonly kind: "exit" }
  /** From now on, each time the session starts `agy` it starts, or fails to, as with a binary gone missing. */
  | { readonly kind: "start"; readonly canStart: boolean };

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
      subtype: fc.constantFrom(...contract.app_to_cli_requests),
    }),
  },
  // The subtypes only the translator names are few among the contract's many, so they get a draw of their own.
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("control" as const),
      subtype: fc.constantFrom(...CODE_SUBTYPES, INVENTED_SUBTYPE),
    }),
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
  { weight: OFTEN, arbitrary: plain("user") },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel_message" as const), pick: fc.nat() }) },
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
      method: fc.constantFrom(...AGENT_REQUESTS),
      isIdReused: fc.oneof(
        { weight: OFTEN, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) },
      ),
    }),
  },
  {
    weight: OFTEN,
    arbitrary: fc.record({ kind: fc.constant("finish" as const), end: fc.constantFrom(...PROMPT_ENDS) }),
  },
  { weight: SOMETIMES, arbitrary: plain("deliver") },
  { weight: 1, arbitrary: plain("exit") },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("start" as const), canStart: fc.boolean() }) },
);

export type { AgentRequestMethod, ModelOp, PromptEnd };
export { modelOpArb };
