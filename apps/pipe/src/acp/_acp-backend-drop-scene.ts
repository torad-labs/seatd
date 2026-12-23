import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { emitText } from "./_acp-end-turn-helpers.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionMapping, AgentAnswer, JsonRecord } from "./acp.types.ts";
import type { SettingsHooks } from "./acp-hook-edge.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/*
 * One Desktop turn on an `agy` whose backend can drop a call, on a clock the test moves. As over its pipe, everything
 * given while it works is in one turn and is answered with it, and a turn it gives up is answered with its words. It
 * refuses every resume, so each session opens a conversation that holds nothing, unless it takes back the one
 * `takenBack` names.
 */

const DROP = "There was a network issue connecting to the server, please try again.";
const DONE: AgentAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
};
const FIRST_DELAY = 2000;

/** `agy` gives the turn up with `message`, and says that it may work later. */
function gaveUp(message: string = DROP): AgentAnswer {
  return { kind: "refused", message, canRetry: true };
}

interface Scene {
  readonly agy: FakeAgy;
  readonly harness: SessionHarness;
  readonly clock: ManualPipeTimer;
  readonly stdin: LineStream;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly facts: SessionFact[];
  /** The turns `agy` was given, each with the answer it ends with. */
  readonly turns: PromiseWithResolvers<AgentAnswer>[];
  results(): JsonRecord[];
  /** `agy` ends the turn it works on. */
  finish(answer: AgentAnswer): Promise<void>;
  /** `agy` replies, and is done. */
  reply(text: string): Promise<void>;
  /** The wait ends, and `agy` is asked to go on. */
  goOn(delay?: number): Promise<void>;
  close(): Promise<void>;
  /** The launcher is told to stop: by a signal it shuts down on, or at once, as when that takes too long. */
  readonly ends: Readonly<Record<"signal" | "forced", () => void>>;
}

interface SceneOptions {
  readonly argv?: readonly string[];
  readonly existingTranscript?: string;
  readonly takenBack?: ReadonlyMap<string, AcpSessionMapping>;
  readonly hooks?: SettingsHooks;
  /** Fields of the first message's own line. */
  readonly first?: JsonRecord;
}

/** The two ways the launcher ends a session before its input does, and what the session is given to hear them. */
function launcherEnds(): Pick<Scene, "ends"> & {
  readonly hears: { readonly shutdown: Promise<void>; onPart(withdraw: () => void): void };
} {
  const shutdown = Promise.withResolvers<void>();
  const parts: (() => void)[] = [];
  return {
    hears: {
      shutdown: shutdown.promise,
      onPart: (withdraw: () => void): void => {
        parts.push(withdraw);
      },
    },
    ends: {
      signal: shutdown.resolve,
      forced: (): void => {
        for (const withdraw of parts) {
          withdraw();
        }
      },
    },
  };
}

/** An `agy` that is given a turn at a time, each begun in `turns`. */
function turnByTurn(turns: PromiseWithResolvers<AgentAnswer>[], canResume: boolean): FakeAgy {
  let current: Promise<AgentAnswer> | undefined;
  return createFakeAgy((method) => {
    if (method === "open" || (method === "reopen" && canResume)) {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "reopen") {
      return { kind: "refused", message: "session not found" };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    if (current === undefined) {
      const turn = Promise.withResolvers<AgentAnswer>();
      turns.push(turn);
      current = turn.promise.finally(() => {
        current = undefined;
      });
    }
    return current;
  });
}

async function startSession(options: SceneOptions = {}): Promise<Scene> {
  const turns: PromiseWithResolvers<AgentAnswer>[] = [];
  const agy = turnByTurn(turns, options.takenBack !== undefined);
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: [...(options.argv ?? []), "--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
    existingTranscript: options.existingTranscript ?? "",
    ...(options.takenBack !== undefined && { initialMappings: options.takenBack }),
  });
  const clock = manualPipeTimer();
  const stdin = createLineStream();
  const facts: SessionFact[] = [];
  const deps = {
    ...harness.deps,
    hooks: options.hooks,
    turnTimer: clock,
    observeInteraction: (fact: SessionFact): void => {
      facts.push(fact);
    },
  };
  const { ends, hears } = launcherEnds();
  const running = runAgyDesktop(deps, stdin.iterable, hears);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  stdin.push({
    type: "user",
    uuid: "first",
    message: { role: "user", content: "Do this exactly once" },
    ...options.first,
  });
  await waitUntil(() => turns.length === 1);
  const results = (): JsonRecord[] => harness.emitted.filter((line) => line.type === "result");
  const finish = async (answer: AgentAnswer): Promise<void> => {
    const before = results().length;
    turns.at(-1)?.resolve(answer);
    await waitUntil(() => clock.pending() > 0 || results().length > before);
  };
  const reply = async (text: string): Promise<void> => {
    emitText(agy, text);
    await finish(DONE);
  };
  const goOn = async (delay: number = FIRST_DELAY): Promise<void> => {
    const before = turns.length;
    clock.advance(delay);
    await waitUntil(() => turns.length > before);
  };
  const close = async (): Promise<void> => {
    stdin.end();
    await running;
  };
  return { agy, harness, clock, stdin, wakeup, facts, turns, results, finish, reply, goOn, close, ends };
}

export type { Scene };
export { DONE, DROP, FIRST_DELAY, gaveUp, startSession };
