import fc from "fast-check";
import contract from "../../../../fixtures/desktop-cli-protocol/protocol-contract.json" with { type: "json" };
import { SESSION_UPDATES } from "./_acp-agent-surface-rows.ts";

/*
 * The operations the session model draws from, each something Desktop or `agy` can do at any moment of a session:
 * Desktop's control requests (every subtype the contract lists, those only the translator names, and one nobody
 * does), messages, answers to question cards, junk lines, interrupts and closing its input; `agy`'s updates of every
 * kind, its requests, and its answers to open prompts.
 */

/** Control subtypes the translator handles by name though the Desktop contract does not list them. */
const CODE_SUBTYPES = [
  "host_sleep_notice",
  "seatd_drain_before_replace",
  "set_mcp_servers",
  "start_shell_task",
];
const INVENTED_SUBTYPE = "future_desktop_control";
/** Every mode Desktop can set; each changes what the translator asks Desktop and what it drops when switched. */
const MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"] as const;
/** How `agy` can answer a prompt: done, stopped after a cancel, or failed. */
const PROMPT_ENDS = ["end_turn", "cancelled", "failed"] as const;
type PromptEnd = (typeof PROMPT_ENDS)[number];
const AGENT_REQUESTS = ["session/request_permission", "elicitation/create", "fs/read_text_file"] as const;
type AgentRequestMethod = (typeof AGENT_REQUESTS)[number];

type ModelOp =
  | { readonly kind: "initialize" }
  | { readonly kind: "control"; readonly subtype: string }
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
  | { readonly kind: "ask"; readonly method: AgentRequestMethod }
  | { readonly kind: "finish"; readonly end: PromptEnd };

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
    arbitrary: fc.record({ kind: fc.constant("ask" as const), method: fc.constantFrom(...AGENT_REQUESTS) }),
  },
  {
    weight: OFTEN,
    arbitrary: fc.record({ kind: fc.constant("finish" as const), end: fc.constantFrom(...PROMPT_ENDS) }),
  },
);

export type { AgentRequestMethod, ModelOp, PromptEnd };
export { modelOpArb };
