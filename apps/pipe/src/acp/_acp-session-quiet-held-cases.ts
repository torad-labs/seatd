import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The quiet model's named sessions in which `agy` still holds the prompt after the person's turn ended
 * (`acp-session-model-quiet.service.test.ts`), checked on every run whatever the generator draws.
 */

/**
 * Hosted CI's draw (`ACP_QUIET_SEED=18472240`), shrunk: a person's turn ends at a reply the transcript wrote, whose
 * record the translator then awaits, while `agy` holds the prompt; the transcript records a second reply, read with no
 * turn open, which is that record and ends the wait; `agy` answers the prompt, begins a call through the driver it
 * never finishes, says the first reply's first word, and the transcript records a reply of it. Nothing is awaited by
 * then, so that reply is the own turn's and ends it, though its call is open.
 */
const A_SECOND_REPLY_WHILE_THE_PROMPT_IS_HELD: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "reply" },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "quiet" },
];

export { A_SECOND_REPLY_WHILE_THE_PROMPT_IS_HELD };
