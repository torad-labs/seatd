/*
 * How a message a Stop reached before any program ran it is said to have ended, by the translator
 * (`acp-stop-unsent.service.ts`) and by the launcher, which holds a message while a model switch waits for its answer
 * (`pipe-held-stop.policy.ts`): both answer it the way a turn `agy` stopped ends.
 */

/**
 * How a turn `agy` stopped ends (`endPromptTurn`, `resultFrame`): a success result whose stop reason is `agy`'s
 * `cancelled`. Claude Code ends a stopped turn with an error instead; #90 decides that for both.
 */
const STOPPED_REASON = "cancelled";

export { STOPPED_REASON };
