import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The quiet model's named sessions (`acp-session-model-quiet.service.test.ts`): each a sequence a reviewer or the
 * model itself found, checked on every run whatever the generator draws.
 */

/** The reviewer's: the whole reply streamed and recorded, then one thought, then nothing. */
const ONE_THOUGHT_AFTER_THE_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "reply" },
  { kind: "update", update: "agent_thought_chunk" },
  { kind: "quiet" },
];

/** A call the driver announces after the reply that the transcript never records, and a chunk of the reply again. */
const AN_UNRECORDED_CALL_AFTER_THE_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "work" },
  { kind: "reply" },
  { kind: "update", update: "tool_call" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "update", update: "tool_call_update" },
  { kind: "quiet" },
];

/** The model's own find: a card answered after the turn ended, and a reply of `agy`'s own while it holds the prompt. */
const A_REPLY_AFTER_A_CARD_AT_REST: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "ask", ask: "leave" },
  { kind: "answer", pick: 0, isAllowed: false },
  { kind: "reply" },
  { kind: "quiet" },
];

/** A card `agy` asks after the turn ended, which the person answers, and nothing after it. */
const A_CARD_ANSWERED_AT_REST: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "ask", ask: "leave" },
  { kind: "answer", pick: 0, isAllowed: true },
  { kind: "quiet" },
];

/**
 * A person's turn whose reply `agy`'s transcript records only well after the turn ended, past any short wait: the
 * driver drew it in the turn, and the step, read with no turn open, is that reply again.
 */
const A_REPLY_RECORDED_LONG_AFTER_ITS_TURN: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "finish", end: "end_turn" },
  { kind: "quiet" },
  { kind: "quiet" },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * `agy`'s own turn, begun through the driver with no step read yet: it says something, writes a step of calls holding
 * it, says its reply and rests; the transcript then records the reply, which is only what came after that step.
 */
const A_REPLY_PAST_A_STEP_OF_CALLS: readonly QuietOp[] = [
  { kind: "update", update: "agent_message_chunk" },
  { kind: "work" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "quiet" },
  { kind: "reply" },
  { kind: "quiet" },
];

/** The model's find: what `agy` said on its own, its turn ended, a Stop with none open, and then its record. */
const A_STOP_BEFORE_THE_RECORD_OF_OWN_TEXT: readonly QuietOp[] = [
  { kind: "update", update: "agent_message_chunk" },
  { kind: "quiet" },
  { kind: "interrupt" },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * The model's find: `agy` says something on its own, rests long enough that its turn ends, says more, and a message
 * waits; the transcript then records all it said as one step.
 */
const OWN_TEXT_OVER_TWO_TURNS: readonly QuietOp[] = [
  { kind: "update", update: "agent_message_chunk" },
  { kind: "quiet" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "waiting", isWaiting: true },
  { kind: "reply" },
];

/**
 * The model's find: the driver's own turn, stopped, whose text the transcript records after a late read of the
 * prompt.
 */
const A_STOPPED_TURN_RECORDED_AFTER_A_LATE_READ: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "interrupt" },
  { kind: "read" },
  { kind: "reply" },
];

/** `agy` asks with no turn open and exits before the person answers: the card it left is gone. */
const AN_EXIT_WITH_A_CARD_OPEN: readonly QuietOp[] = [
  { kind: "ask", ask: "leave" },
  { kind: "exit" },
  { kind: "quiet" },
];

/** A person's turn whose reply the transcript drew, then a thought: new work, not a copy of that reply. */
const A_THOUGHT_AFTER_A_DRAWN_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "update", update: "agent_thought_chunk" },
  { kind: "quiet" },
];

/**
 * A person's turn ended at its reply while `agy` holds the prompt, the driver owing the reply's copy; `agy` then runs
 * a call and answers the prompt: the call opened a turn of `agy`'s own, which that answer ends, as the driver sends a
 * prompt's lines before its answer.
 */
const A_CALL_THEN_THE_HELD_PROMPT_ANSWERED: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "update", update: "tool_call" },
  { kind: "update", update: "tool_call_update" },
  { kind: "finish", end: "end_turn" },
  { kind: "quiet" },
];

/**
 * A thought after a reply the driver streamed whole, so nothing is owed: it opens a turn of `agy`'s own the answer
 * ends.
 */
const A_THOUGHT_AFTER_A_WHOLE_REPLY_THEN_THE_ANSWER: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "say", word: 1 },
  { kind: "say", word: 2 },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "update", update: "agent_thought_chunk" },
  { kind: "finish", end: "end_turn" },
  { kind: "quiet" },
];

/**
 * The reviewer's seed (`ACP_QUIET_SEED=-49158804`), shrunk: a person's reply the transcript wrote first, so the
 * driver owes it; a second reply step while `agy` holds the prompt, which the translator passes over; words said with
 * no turn open, a Stop, more words, `agy`'s cancelled answer, and a reply. What was withheld as the owed copy's start
 * goes with the answer, and the reply step draws what was said once.
 */
const A_STOP_BETWEEN_WORDS_WHILE_A_COPY_IS_OWED: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "reply" },
  { kind: "say", word: 0 },
  { kind: "interrupt" },
  { kind: "say", word: 1 },
  { kind: "finish", end: "end_turn" },
  { kind: "reply" },
];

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

/**
 * The one turn of `agy`'s own nothing ends on its own: a thought with no prompt held, the transcript read and no step
 * after it. Desktop shows it running until `agy`'s next reply, a person's message, a Stop or an exit.
 */
const A_THOUGHT_WITH_NO_PROMPT_HELD: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "finish", end: "end_turn" },
  { kind: "quiet" },
  { kind: "update", update: "agent_thought_chunk" },
  { kind: "quiet" },
];

/**
 * The reviewer's seed `ACP_QUIET_SEED=-1598450967`, as this model shrinks it: two messages, the second steering the
 * first; a reply the driver owes; the first prompt's answer, which closes nothing, as `agy` holds the second; words,
 * then the held prompt's answer. The words may be the owed copy's start, and go with that answer.
 */
const AN_OLDER_ANSWER_WHILE_A_COPY_IS_OWED: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "deliver" },
  { kind: "say", word: 0 },
  { kind: "finish", end: "end_turn" },
];

/**
 * The model's find (`ACP_QUIET_SEED=-2071641368`): a person's turn says words and ends at `agy`'s answer, the
 * translator awaiting a record of them (as it does even when a step in the turn recorded them); `agy` then begins a
 * call through the driver it never finishes, says the same words, and the transcript records a reply of them. That
 * reply is read as the record of the ended turn's words and passed over, so the turn of `agy`'s own stays open while
 * its call does: Desktop shows it running until `agy`'s next reply, a person's message, a Stop or an exit.
 */
const A_REPLY_THAT_REPEATS_UNRECORDED_WORDS: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "say", word: 0 },
  { kind: "finish", end: "end_turn" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * The model's find: a reply the transcript drew in the turn, more text the driver said after it, then that text
 * recorded.
 */
const MORE_TEXT_AFTER_A_RECORDED_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "reply" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "finish", end: "end_turn" },
  { kind: "reply" },
];

/**
 * The reviewer's two seeds (`ACP_QUIET_SEED=1601757251` and `=-1598450967`), shrunk: a message, a chunk, a second
 * message while `agy` holds the first prompt, a chunk, the first prompt done, and the reply recorded.
 */
const THE_REVIEWERS_SEEDS: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "user" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "finish", end: "end_turn" },
  { kind: "reply" },
];

/**
 * A person's reply the transcript wrote before the driver said any of it, which the driver then sends whole once the
 * turn ended.
 */
const A_REPLY_THE_DRIVER_SENDS_AFTER_ITS_TURN: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "echo" },
  { kind: "quiet" },
];

/**
 * A person's reply the transcript wrote first, so the driver still owes it, then their next message, whose reply
 * begins with the same words: nothing owed outlives the new turn, and the reply is drawn whole.
 */
const A_REPLY_THAT_BEGINS_AS_THE_LAST_BEGAN: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "say", word: 1 },
  { kind: "say", word: 2 },
  { kind: "reply" },
  { kind: "quiet" },
];

/** Two turns in a row whose replies are the same words, the second while `agy` still holds the first prompt. */
const THE_SAME_REPLY_TWICE: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "say", word: 2 },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "say", word: 2 },
  { kind: "reply" },
  { kind: "quiet" },
];

/**
 * The model's find: `agy`'s own turn, with no step read, says words while a call runs; its quiet ends the turn, and
 * the step then written records those words.
 */
const WORDS_WHILE_A_CALL_RUNS: readonly QuietOp[] = [
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "update", update: "tool_call_update" },
  { kind: "quiet" },
  { kind: "reply" },
];

/**
 * The model's find: a reply streamed and recorded, the same words and more said after it in the turn, the prompt
 * answered, and a step that records what came after the reply.
 */
const THE_SAME_WORDS_PAST_A_RECORDED_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "say", word: 2 },
  { kind: "reply" },
  { kind: "say", word: 2 },
  { kind: "say", word: 0 },
  { kind: "finish", end: "end_turn" },
  { kind: "work" },
];

export {
  A_CALL_THEN_THE_HELD_PROMPT_ANSWERED,
  A_CARD_ANSWERED_AT_REST,
  A_REPLY_AFTER_A_CARD_AT_REST,
  A_REPLY_PAST_A_STEP_OF_CALLS,
  A_REPLY_RECORDED_LONG_AFTER_ITS_TURN,
  A_REPLY_THAT_BEGINS_AS_THE_LAST_BEGAN,
  A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
  A_REPLY_THE_DRIVER_SENDS_AFTER_ITS_TURN,
  A_SECOND_REPLY_WHILE_THE_PROMPT_IS_HELD,
  A_STOP_BEFORE_THE_RECORD_OF_OWN_TEXT,
  A_STOP_BETWEEN_WORDS_WHILE_A_COPY_IS_OWED,
  A_STOPPED_TURN_RECORDED_AFTER_A_LATE_READ,
  A_THOUGHT_AFTER_A_DRAWN_REPLY,
  A_THOUGHT_AFTER_A_WHOLE_REPLY_THEN_THE_ANSWER,
  A_THOUGHT_WITH_NO_PROMPT_HELD,
  AN_EXIT_WITH_A_CARD_OPEN,
  AN_OLDER_ANSWER_WHILE_A_COPY_IS_OWED,
  AN_UNRECORDED_CALL_AFTER_THE_REPLY,
  MORE_TEXT_AFTER_A_RECORDED_REPLY,
  ONE_THOUGHT_AFTER_THE_REPLY,
  OWN_TEXT_OVER_TWO_TURNS,
  THE_REVIEWERS_SEEDS,
  THE_SAME_REPLY_TWICE,
  THE_SAME_WORDS_PAST_A_RECORDED_REPLY,
  WORDS_WHILE_A_CALL_RUNS,
};
