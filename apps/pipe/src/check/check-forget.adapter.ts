import { forgetArgsOf } from "./check-conversation.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { scrubbedText } from "./check-scrub.policy.ts";

/*
 * Asks the agent to delete the conversation a run created, with the agent's own delete command (`forget` in the
 * check data). The check writes nothing in the agent's store itself: the agent alone knows which of its files,
 * indexes and caches a conversation is, and changes them together. What the command could not do is said on the
 * run's stderr, which a triggered run keeps in its errors log, and the run's record says the conversation is still
 * there.
 */

/** How much of the command's own words are kept when it fails. */
const KEPT_CHARACTERS = 500;

/** Runs `command` within `limitMs`, answering its exit code and what it said; a command that cannot start says why. */
async function exitOf(
  command: readonly string[],
  input: { readonly env: Readonly<Record<string, string | undefined>>; readonly limitMs: number },
): Promise<{ readonly code: number | null; readonly said: string }> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([...command], {
      env: { ...input.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error: unknown) {
    return { code: null, said: String(error) };
  }
  const timer = setTimeout(() => child.kill("SIGKILL"), input.limitMs);
  try {
    const [output, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, said: `${output}${errors}` };
  } finally {
    clearTimeout(timer);
  }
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
    readonly env: Readonly<Record<string, string | undefined>>;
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
  const { code, said } = await exitOf([input.agent, ...args], {
    env: input.env,
    limitMs: check.times.forgetMs,
  });
  if (code === 0) {
    return undefined;
  }
  process.stderr.write(
    `seatd-pipe --check: ${command} exited ${String(code)}, so conversation ${input.id} is still in ${check.agent}'s history: ${scrubbedText(said).trim().slice(-KEPT_CHARACTERS)}\n`,
  );
  return `${command} exited ${String(code)}`;
}

export { forgetConversation };
