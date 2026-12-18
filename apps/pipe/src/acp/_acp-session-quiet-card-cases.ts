import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The quiet model's named sessions of a turn `agy` begins on its own while a card it asked is open at rest
 * (`acp-session-model-quiet.service.test.ts`). The card keeps Desktop told `requires_action` across that turn's end,
 * so what follows is a turn of its own however the card is answered. A thought or a call alone after `agy`'s reply,
 * with no prompt held, is the turn nothing ends on its own (`A_THOUGHT_WITH_NO_PROMPT_HELD`): Desktop shows it
 * running until `agy`'s next reply, a person's message, a Stop or an exit, as it does with no card.
 */

const ASK: QuietOp = { kind: "ask", method: "session/request_permission", isIdReused: false };
const DENY: QuietOp = { kind: "answer", pick: 0, isAllowed: false };
const ALLOW: QuietOp = { kind: "answer", pick: 0, isAllowed: true };
const THOUGHT: QuietOp = { kind: "update", update: "agent_thought_chunk" };

/** A person's turn that says words and ends at `agy`'s answer, then a card `agy` asks with no turn open. */
const A_CARD_AT_REST: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "say", word: 0 },
  { kind: "finish", end: "end_turn" },
  ASK,
  { kind: "read" },
];

/** `agy` says words of its own and its transcript records them as a reply: that turn of its own ends. */
const AN_OWN_REPLY: readonly QuietOp[] = [{ kind: "say", word: 0 }, { kind: "reply" }];

/**
 * Hosted CI's draw `ACP_QUIET_SEED=-828126570`, shrunk: with the card open, `agy`'s own reply, a thought after it, and
 * the card denied.
 */
const A_THOUGHT_AFTER_AN_OWN_REPLY_WITH_A_CARD_AT_REST: readonly QuietOp[] = [
  ...A_CARD_AT_REST,
  ...AN_OWN_REPLY,
  THOUGHT,
  DENY,
  { kind: "quiet" },
];

/** The same draw's neighbours: the card allowed, a call instead of the thought, the card answered first, two cards. */
const NEIGHBOURS: readonly (readonly [string, readonly QuietOp[]])[] = [
  ["the card allowed", [...A_CARD_AT_REST, ...AN_OWN_REPLY, THOUGHT, ALLOW, { kind: "quiet" }]],
  [
    "a call instead of the thought",
    [...A_CARD_AT_REST, ...AN_OWN_REPLY, { kind: "update", update: "tool_call" }, DENY, { kind: "quiet" }],
  ],
  [
    "a call, finished, instead of the thought",
    [
      ...A_CARD_AT_REST,
      ...AN_OWN_REPLY,
      { kind: "update", update: "tool_call" },
      { kind: "update", update: "tool_call_update" },
      DENY,
      { kind: "quiet" },
    ],
  ],
  [
    "the card answered before the reply",
    [...A_CARD_AT_REST, { kind: "say", word: 0 }, DENY, { kind: "reply" }, THOUGHT, { kind: "quiet" }],
  ],
  ["two cards", [...A_CARD_AT_REST, ASK, ...AN_OWN_REPLY, THOUGHT, DENY, DENY, { kind: "quiet" }]],
];

export { A_THOUGHT_AFTER_AN_OWN_REPLY_WITH_A_CARD_AT_REST, NEIGHBOURS as CARD_AT_REST_NEIGHBOURS };
