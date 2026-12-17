import { removeFolderSync } from "../adapters/host-files/check-files.adapter.ts";
import { heldBackBy } from "./check-conversation.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import type { CheckEnv } from "./check-env.policy.ts";
import { forgetConversation } from "./check-forget.adapter.ts";
import { unreadWhy } from "./check-left.policy.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import type { ConversationMark } from "./check-record.types.ts";
import type { RunningSession } from "./check-session.adapter.ts";
import { noteLeft } from "./check-sweep.adapter.ts";

/*
 * How a check run ends, once, whoever ends it, and what it may remove. Its session is closed; then, unless the run is
 * kept or a process of it outlived the close, its folder is removed and the agent asked with its own delete command
 * for the conversation the run created. A process that outlived the close may still use the folder and write that
 * conversation, so then neither is touched: the person is told which folder is left, and the folder notes who the run
 * was, so a later check removes it once the run is gone (`check-sweep.adapter.ts`). The end never fails: what went
 * wrong is said and becomes the conversation's reason, so the run's record is always written. An end cut short
 * before the agent named the conversation records that one may remain, unnamed.
 *
 * Stop signals end the run through its own path, never by exiting the process: the first stops waiting on the
 * scenarios, the second stops waiting on the end. That forced end kills the delete's process group and, at once,
 * every process of the run, each only as the process it was when read; the folder is then removed, or, if something
 * could not be ended, left with a note naming it. The run returns either way, so whoever took its lock gives it back.
 */

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const STOPPED =
  "a second stop signal ended the run before the agent's delete finished, so whether it removed the conversation is not known";
const FORCED = "a second stop signal ended the run";
/** What a person is told when the first stop signal is taken. */
const FIRST_STOP = "seatd-pipe --check: stopping the run; a second stop signal ends it at once";
const UNNAMED =
  "the run ended before the agent named the conversation it may have opened, so it was not deleted";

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
  readonly session: Pick<RunningSession, "close" | "conversation" | "endNow" | "mark">;
  /** The agent's program, as the run found it. */
  readonly agent: string;
}

/** Ends a run: `end` once, whoever asks first, and never rejects; `force` at once, for a second stop signal. */
interface Ender {
  end(): Promise<Ended>;
  force(): Ended;
}

/** Leaves the run's folder in place, unless kept: notes who the run was in it, and tells the person. */
function leaveFolder(input: EndInput, rows: readonly ProcessRow[], why: string): void {
  if (input.isKept) {
    return;
  }
  noteLeft(input.folder, { pid: process.pid, mark: input.session.mark, rows });
  process.stderr.write(`seatd-pipe --check: the run's folder ${input.folder} is left in place: ${why}\n`);
}

/** The conversation the run ended with: the one the agent named, or one that may remain unnamed, and why. */
function conversationOn(input: EndInput, reason: string): ConversationMark {
  const id = input.session.conversation();
  if (id === undefined) {
    return { id, isRemoved: false, reason: `${UNNAMED}: ${reason}` };
  }
  return { id, isRemoved: false, reason };
}

/** How far an end got: once its session closed, its folder was removed or left by the end itself. */
interface EndState {
  isClosed: boolean;
}

async function endOnce(
  input: EndInput,
  step: { readonly stop: AbortSignal; readonly state: EndState },
): Promise<Ended> {
  const { stop } = step;
  const left = await input.session.close();
  step.state.isClosed = true;
  const held = heldBackBy({ isKept: input.isKept, left: left.length, agent: input.check.agent });
  if (held === undefined) {
    removeFolderSync(input.folder);
  } else {
    leaveFolder(
      input,
      left,
      `${String(left.length)} process(es) of the run outlived it and may still use it`,
    );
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

/**
 * Ends every process of a run whose end was forced before its session closed, then removes its folder, or leaves it
 * with a note naming what could not be ended, or, when the process table could not be read, what could not be
 * confirmed ended; answers those.
 */
function endForced(input: EndInput): readonly ProcessRow[] {
  try {
    const ended = input.session.endNow();
    const { left } = ended;
    if (!ended.isConfirmed) {
      leaveFolder(input, left, unreadWhy(ended));
    } else if (left.length > 0) {
      const pids = left.map((row) => String(row.pid)).join(", ");
      leaveFolder(input, left, `process(es) ${pids} of the run could not be ended and may still use it`);
    } else if (!input.isKept) {
      removeFolderSync(input.folder);
    }
    return left;
  } catch (error: unknown) {
    // What still runs is not known, so the folder is left without a note, never to be removed by a later check.
    process.stderr.write(
      `seatd-pipe --check: the run's end was forced and failed, and its folder ${input.folder} is left in place: ${String(error)}\n`,
    );
    return [];
  }
}

/** What an end that failed part way leaves: nothing known of its processes, its conversation not removed, and why. */
function failedEnd(input: EndInput, error: unknown): Ended {
  const why = `the run's end failed: ${String(error)}`;
  process.stderr.write(`seatd-pipe --check: ${why}\n`);
  return { left: [], conversation: conversationOn(input, why) };
}

function enderOf(input: EndInput): Ender {
  const stopper = new AbortController();
  const state: EndState = { isClosed: false };
  let ending: Promise<Ended> | undefined;
  return {
    end: (): Promise<Ended> => {
      ending ??= endOnce(input, { stop: stopper.signal, state }).catch(
        (error: unknown): Ended => failedEnd(input, error),
      );
      return ending;
    },
    force: (): Ended => {
      stopper.abort();
      // Once the session closed, the end itself ended the run's processes and removed or left the folder.
      let left: readonly ProcessRow[] = [];
      if (!state.isClosed) {
        left = endForced(input);
      }
      // The agent's delete is asked only once the session closed: a run forced before that never asked it.
      let stopped = STOPPED;
      if (!state.isClosed || input.session.conversation() === undefined) {
        stopped = FORCED;
      }
      const reason =
        heldBackBy({ isKept: input.isKept, left: left.length, agent: input.check.agent }) ?? stopped;
      return { left, conversation: conversationOn(input, reason) };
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
    } else {
      process.stderr.write(`${FIRST_STOP}\n`);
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
export { enderOf, FIRST_STOP, stopSignals };
