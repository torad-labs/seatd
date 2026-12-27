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

/**
 * The words of the ended turn its own reply step recorded, with later words said after it: the translator awaits a
 * record only of those later words, so `agy`'s own reply of the first is its turn's reply (the review of #443).
 */
const A_REPLY_OF_WORDS_A_STEP_IN_THE_TURN_RECORDED: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "say", word: 1 },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * The ended turn's words still awaited when `agy`'s own turn begins, then a step of no words read at rest, which
 * leaves nothing awaited: `agy`'s own reply of those words is its turn's reply (the review of #443).
 */
const A_REPLY_AFTER_A_STEP_CLEARED_THE_RECORD: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "tool_call" },
  { kind: "work" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * The model's find (`ACP_QUIET_SEED=-642734768`, shrunk): the person's turn ends at a reply the transcript wrote that
 * the driver said none of, so the translator drew it whole and awaits its record; the driver's late copy of it
 * passes, and `agy`'s own reply of its first words is read as that record. The turn of `agy`'s own stays running
 * until a person's message.
 */
const A_REPLY_THAT_REPEATS_A_DRAWN_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "echo" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * A person's message queued behind the running turn begins its own turn in the same operation the first ends: that
 * turn's words are its own alone, the first turn's recorded at its end. `agy`'s own reply of the first turn's words,
 * after the queued turn said others, is no record of the queued turn, so it is the own turn's reply (the review of
 * #443).
 */
const A_REPLY_AFTER_A_QUEUED_TURN: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "user", priority: "later" },
  { kind: "finish", end: "end_turn" },
  { kind: "read" },
  { kind: "say", word: 1 },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "quiet" },
];

// Seed -101045820: a call lands before the driver opens the turn that repeats the words.
const SAME_WORDS_AFTER_HELD_CALL: readonly QuietOp[] = [
  { kind: "user", priority: "later" },
  { kind: "say", word: 1 },
  { kind: "read" },
  { kind: "reply" },
  { kind: "outwait" },
  { kind: "work" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 1 },
  { kind: "reply" },
  { kind: "quiet" },
];

export {
  A_REPLY_AFTER_A_QUEUED_TURN,
  A_REPLY_AFTER_A_STEP_CLEARED_THE_RECORD,
  A_REPLY_OF_OTHER_WORDS,
  A_REPLY_OF_WORDS_A_STEP_IN_THE_TURN_RECORDED,
  A_REPLY_THAT_REPEATS_A_DRAWN_REPLY,
  A_STEER_BEFORE_A_REPLY_OF_OTHER_WORDS,
  A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
  SAME_WORDS_AFTER_HELD_CALL,
};
