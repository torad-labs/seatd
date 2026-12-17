import { removeFolderSync } from "../adapters/host-files/check-files.adapter.ts";
import { heldBackBy } from "./check-conversation.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import type { CheckEnv } from "./check-env.policy.ts";
import { forgetConversation } from "./check-forget.adapter.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import type { ConversationMark } from "./check-record.types.ts";
import type { RunningSession } from "./check-session.adapter.ts";

/*
 * How a check run ends, once, whoever ends it, and what it may remove. Its session is closed; then, unless the run is
 * kept or a process of it outlived the close, its folder is removed and the agent asked with its own delete command
 * for the conversation the run created. A process that outlived the close may still use the folder and write that
 * conversation, so then neither is touched, and the person is told which folder is left. The end never fails: what
 * went wrong is said and becomes the conversation's reason, so the run's record is always written.
 *
 * Stop signals end the run through its own path, never by exiting the process: the first stops waiting on the
 * scenarios, the second stops waiting on the end (the delete's process group is killed and nothing is removed, as
 * the run's processes may still run). The run returns either way, so whoever took its lock gives it back.
 */

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const STOPPED =
  "a second stop signal ended the run before the agent's delete finished, so whether it removed the conversation is not known";

/** What a run left once it ended: processes that outlived its close, and its conversation. */
interface Ended {
  readonly left: readonly ProcessRow[];
  readonly conversation: ConversationMark | undefined;
}

interface EndInput {
  readonly check: AgentCheck;
  readonly env: CheckEnv;
  readonly isKept: boolean;
  readonly folder: string;
  readonly session: Pick<RunningSession, "close" | "conversation">;
  /** The agent's program, as the run found it. */
  readonly agent: string;
}

/** Ends a run: `end` once, whoever asks first, and never rejects; `force` at once, for a second stop signal. */
interface Ender {
  end(): Promise<Ended>;
  force(): Ended;
}

function sayFolderLeft(input: EndInput, why: string): void {
  if (!input.isKept) {
    process.stderr.write(`seatd-pipe --check: the run's folder ${input.folder} is left in place: ${why}\n`);
  }
}

async function endOnce(input: EndInput, stop: AbortSignal): Promise<Ended> {
  const left = await input.session.close();
  const held = heldBackBy({ isKept: input.isKept, left: left.length, agent: input.check.agent });
  if (held === undefined) {
    removeFolderSync(input.folder);
  } else {
    sayFolderLeft(input, `${String(left.length)} process(es) of the run outlived it and may still use it`);
  }
  const id = input.session.conversation();
  if (id === undefined) {
    return { left, conversation: undefined };
  }
  if (held !== undefined) {
    return { left, conversation: { id, isRemoved: false, reason: held } };
  }
  const reason = await forgetConversation(input.check, { agent: input.agent, id, env: input.env, stop });
  return { left, conversation: { id, isRemoved: reason === undefined, reason } };
}

/** What an end that failed part way leaves: nothing known of its processes, its conversation not removed, and why. */
function failedEnd(input: EndInput, error: unknown): Ended {
  const why = `the run's end failed: ${String(error)}`;
  process.stderr.write(`seatd-pipe --check: ${why}\n`);
  const id = input.session.conversation();
  if (id === undefined) {
    return { left: [], conversation: undefined };
  }
  return { left: [], conversation: { id, isRemoved: false, reason: why } };
}

function enderOf(input: EndInput): Ender {
  const stopper = new AbortController();
  let ending: Promise<Ended> | undefined;
  return {
    end: (): Promise<Ended> => {
      ending ??= endOnce(input, stopper.signal).catch((error: unknown): Ended => failedEnd(input, error));
      return ending;
    },
    force: (): Ended => {
      stopper.abort();
      sayFolderLeft(
        input,
        "a second stop signal ended the run before its processes were known to have ended",
      );
      const id = input.session.conversation();
      if (id === undefined) {
        return { left: [], conversation: undefined };
      }
      const reason = heldBackBy({ isKept: input.isKept, left: 0, agent: input.check.agent }) ?? STOPPED;
      return { left: [], conversation: { id, isRemoved: false, reason } };
    },
  };
}

/** The stop signals a run listens for: the first, the second, whether any came, and how to stop listening. */
interface StopSignals {
  readonly first: Promise<void>;
  readonly second: Promise<void>;
  isStopped(): boolean;
  release(): void;
}

function stopSignals(): StopSignals {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let signals = 0;
  const handler = (): void => {
    signals += 1;
    if (signals > 1) {
      second.resolve();
    }
    first.resolve();
  };
  for (const name of STOP_SIGNALS) {
    process.on(name, handler);
  }
  return {
    first: first.promise,
    second: second.promise,
    isStopped: (): boolean => signals > 0,
    release: (): void => {
      for (const name of STOP_SIGNALS) {
        process.off(name, handler);
      }
    },
  };
}

export type { Ended, StopSignals };
export { enderOf, stopSignals };
