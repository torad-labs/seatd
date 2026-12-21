import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The model's find (`ACP_QUIET_SEED=-1069315357`, shrunk): `A_REPLY_THAT_REPEATS_UNRECORDED_WORDS` with a message
 * steered into the person's turn after its words. The steer is that turn's, so the translator still awaits a record
 * of the words when the turn ends (it clears that record only as the next person's turn begins), and `agy`'s own reply
 * of the same words is read as that record: the turn of `agy`'s own stays running until a person's message.
 */
const A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "say", word: 0 },
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
];

export { A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS };
