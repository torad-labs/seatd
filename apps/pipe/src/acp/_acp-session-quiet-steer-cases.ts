import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The model's find (`ACP_QUIET_SEED=-1069315357`, shrunk): `A_REPLY_THAT_REPEATS_UNRECORDED_WORDS` with a message
 * steered into the person's turn after its words. The steer is that turn's, so the translator still awaits a record
 * of the words when the turn ends (it clears that record only as the next person's turn begins), and `agy`'s own reply
 * of the same words is read as that record: the turn of `agy`'s own stays running until a person's message.
 */
/** Where the message steered into the person's turn, and `agy`'s own word after the turn ended, sit. */
const STEER_AT = 2;
const OWN_WORD_AT = 5;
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

/**
 * The same, but `agy`'s own reply says other words than the ended turn's: it cannot be their record, so it is the own
 * turn's reply, and ends that turn once quiet; with the steer, as without it (the review of #443).
 */
const A_STEER_BEFORE_A_REPLY_OF_OTHER_WORDS: readonly QuietOp[] =
  A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS.map((op: QuietOp, at: number): QuietOp => {
    if (at === OWN_WORD_AT) {
      return { kind: "say", word: 1 };
    }
    return op;
  });
const A_REPLY_OF_OTHER_WORDS: readonly QuietOp[] = A_STEER_BEFORE_A_REPLY_OF_OTHER_WORDS.filter(
  (_op: QuietOp, at: number): boolean => at !== STEER_AT,
);

export {
  A_REPLY_OF_OTHER_WORDS,
  A_STEER_BEFORE_A_REPLY_OF_OTHER_WORDS,
  A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
};
