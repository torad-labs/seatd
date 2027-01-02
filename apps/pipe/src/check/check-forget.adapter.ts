import { type ChildEnd, runChild } from "./check-child.adapter.ts";
import { forgetArgsOf } from "./check-conversation.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import type { CheckEnv } from "./check-env.policy.ts";
import { scrubbedText } from "./check-scrub.policy.ts";

/*
 * Asks the agent to delete the conversation a run created, with the agent's own delete command (`forget` in the
 * check data). The check writes nothing in the agent's store itself: the agent alone knows which of its files,
 * indexes and caches a conversation is, and changes them together. What the command could not do is said on the
 * run's stderr, which a triggered run keeps in its errors log, and the run's record says the conversation is still
 * there, and why. The command's end is the check's to decide (`check-child.adapter.ts`).
 */

/** How much of the command's own words are kept when it fails. */
const KEPT_CHARACTERS = 500;

/** Why the agent's delete did not remove the conversation, from how its command ended. */
function reasonOf(command: string, input: { readonly end: ChildEnd; readonly limitMs: number }): string {
  const { end } = input;
  if (end.how === "timedOut") {
    return `${command} did not end within ${String(input.limitMs)} ms and was ended`;
  }
  if (end.how === "stopped") {
    return `a second stop signal ended the run while ${command} ran, so whether it removed the conversation is not known`;
  }
  if (end.how === "notStarted") {
    return `${command} could not start`;
  }
  return `${command} exited ${String(end.code)}`;
}

/**
 * Asks the agent's own delete command to remove conversation `id`, run as the agent is run, within its time. Answers
 * why the conversation is still in the agent's history, or undefined when the agent removed it.
 */
async function forgetConversation(
  check: AgentCheck,
  input: {
    readonly agent: string;
    readonly id: string;
    /** The run's environment, the translator's own base: nothing of a session or seat the person runs. */
    readonly env: CheckEnv;
    readonly stop: AbortSignal;
  },
): Promise<string | undefined> {
  if (check.forget.length === 0) {
    return `the check names no delete command for ${check.agent}`;
  }
  const args = forgetArgsOf(check.forget, input.id);
  if (args === undefined) {
    return `${input.id} is not a plain conversation id, so no delete was asked`;
  }
  const command = [input.agent, ...args].join(" ");
  const end = await runChild([input.agent, ...args], {
    env: input.env,
    limitMs: check.times.forgetMs,
    stop: input.stop,
  });
  if (end.how === "exited" && end.code === 0) {
    return undefined;
  }
  const reason = reasonOf(command, { end, limitMs: check.times.forgetMs });
  process.stderr.write(
    `seatd-pipe --check: ${reason}, so conversation ${input.id} is still in ${check.agent}'s history: ${scrubbedText(end.said).trim().slice(-KEPT_CHARACTERS)}\n`,
  );
  return reason;
}

export { forgetConversation };
