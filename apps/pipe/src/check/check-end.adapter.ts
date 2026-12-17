import { removeFolderSync } from "../adapters/host-files/check-files.adapter.ts";
import { heldBackBy } from "./check-conversation.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { forgetConversation } from "./check-forget.adapter.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import type { ConversationMark } from "./check-record.types.ts";
import type { RunningSession } from "./check-session.adapter.ts";

/*
 * How a check run ends, once, whoever ends it. Its session is closed, its folder removed unless kept, and the agent
 * asked with its own delete command for the conversation the run created, unless the run is kept or a process of it
 * outlived its close (the agent may still be writing that conversation). A first stop signal ends the run this way
 * and then writes its record. A second ends it at once, whatever it is waiting on: the delete's process group is
 * killed, the folder removed, and the record written with the conversation not removed and why.
 */

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const INTERRUPTED_EXIT = 130;
const STOPPED =
  "a second stop signal ended the run before the agent's delete finished, so whether it removed the conversation is not known";

/** What a run left once it ended: processes that outlived its close, and its conversation. */
interface Ended {
  readonly left: readonly ProcessRow[];
  readonly conversation: ConversationMark | undefined;
}

interface EndInput {
  readonly check: AgentCheck;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isKept: boolean;
  readonly folder: string;
  readonly session: RunningSession;
  /** The agent's program, as the run found it. */
  readonly agent: string;
}

/** Ends a run: `end` once, whoever asks first; `force` at once, for a second stop signal. */
interface Ender {
  end(): Promise<Ended>;
  force(): Ended;
}

async function endOnce(input: EndInput, stop: AbortSignal): Promise<Ended> {
  const left = await input.session.close();
  if (!input.isKept) {
    removeFolderSync(input.folder);
  }
  const id = input.session.conversation();
  if (id === undefined) {
    return { left, conversation: undefined };
  }
  const held = heldBackBy({ isKept: input.isKept, left: left.length, agent: input.check.agent });
  if (held !== undefined) {
    return { left, conversation: { id, isRemoved: false, reason: held } };
  }
  const reason = await forgetConversation(input.check, { agent: input.agent, id, env: input.env, stop });
  return { left, conversation: { id, isRemoved: reason === undefined, reason } };
}

function enderOf(input: EndInput): Ender {
  const stopper = new AbortController();
  let ending: Promise<Ended> | undefined;
  return {
    end: (): Promise<Ended> => {
      ending ??= endOnce(input, stopper.signal);
      return ending;
    },
    force: (): Ended => {
      stopper.abort();
      if (!input.isKept) {
        removeFolderSync(input.folder);
      }
      const id = input.session.conversation();
      if (id === undefined) {
        return { left: [], conversation: undefined };
      }
      const reason = heldBackBy({ isKept: input.isKept, left: 0, agent: input.check.agent }) ?? STOPPED;
      return { left: [], conversation: { id, isRemoved: false, reason } };
    },
  };
}

/**
 * Ends the run on a stop signal: the first ends it in order (`first`), then exits; a later one ends it at once
 * (`forced`) and exits, whatever the first is still waiting on. Answers how to stop listening.
 */
function onStopSignals(input: { first(): Promise<unknown>; forced(): void }): () => void {
  let signals = 0;
  const handler = (): void => {
    signals += 1;
    if (signals > 1) {
      try {
        input.forced();
      } finally {
        process.exit(INTERRUPTED_EXIT);
      }
    }
    input.first().then(
      () => {
        process.exit(INTERRUPTED_EXIT);
      },
      (error: unknown) => {
        process.stderr.write(`seatd-pipe --check: ending the run: ${String(error)}\n`);
        process.exit(INTERRUPTED_EXIT);
      },
    );
  };
  for (const name of STOP_SIGNALS) {
    process.on(name, handler);
  }
  return (): void => {
    for (const name of STOP_SIGNALS) {
      process.off(name, handler);
    }
  };
}

export type { Ended };
export { enderOf, onStopSignals };
