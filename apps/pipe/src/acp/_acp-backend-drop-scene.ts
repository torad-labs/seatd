import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { emitText } from "./_acp-end-turn-helpers.ts";
import {
  AGY_HELLO,
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  type LineStream,
  ROSTER_RESULT,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import type { SettingsHooks } from "./acp-hook-edge.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/*
 * One Desktop turn on an `agy` whose backend can drop a reply, on a clock the test moves. It refuses every resume, so
 * each session opens a conversation that holds nothing, unless it takes back the one `takenBack` names.
 */

const DROP = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
/** An ordinary finish says what the prompt used. */
const DONE: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
};
const BARE_DONE: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const FIRST_DELAY = 2000;
const SESSION_NOT_FOUND = -32_004;

interface Scene {
  readonly agy: FakeAgy;
  readonly harness: SessionHarness;
  readonly clock: ManualPipeTimer;
  readonly stdin: LineStream;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly facts: SessionFact[];
  readonly answers: PromiseWithResolvers<AcpAnswer>[];
  results(): JsonRecord[];
  finish(text: string, answer?: AcpAnswer): Promise<void>;
  close(): Promise<void>;
  /** The launcher is told to stop: by a signal it shuts down on, or at once, as when that takes too long. */
  readonly ends: Readonly<Record<"signal" | "forced", () => void>>;
}

interface SceneOptions {
  readonly canRetryAgyDrops?: boolean;
  readonly argv?: readonly string[];
  readonly existingTranscript?: string;
  readonly takenBack?: ReadonlyMap<string, AcpSessionMapping>;
  readonly hooks?: SettingsHooks;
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

async function startSession(options: SceneOptions = {}): Promise<Scene> {
  const answers: PromiseWithResolvers<AcpAnswer>[] = [];
  const agy = createFakeAgy((method) => {
    if (method === "initialize") {
      return { kind: "result", result: AGY_HELLO };
    }
    if (method === "session/new" || (method === "session/resume" && options.takenBack !== undefined)) {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/resume") {
      return { kind: "refused", code: SESSION_NOT_FOUND, message: "session not found" };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    const pending = Promise.withResolvers<AcpAnswer>();
    answers.push(pending);
    return pending.promise;
  });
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
    canSteerTurns: true,
    canRetryAgyDrops: options.canRetryAgyDrops ?? true,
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
  stdin.push({ type: "user", uuid: "first", message: { role: "user", content: "Do this exactly once" } });
  await waitUntil(() => answers.length === 1);
  const results = (): JsonRecord[] => harness.emitted.filter((line) => line.type === "result");
  const finish = async (text: string, answer: AcpAnswer = DONE): Promise<void> => {
    emitText(agy, text);
    answers.at(-1)?.resolve(answer);
    await waitUntil(() => clock.pending() > 0 || results().length > 0);
  };
  const close = async (): Promise<void> => {
    stdin.end();
    await running;
  };
  return { agy, harness, clock, stdin, wakeup, facts, answers, results, finish, close, ends };
}

export type { Scene };
export { BARE_DONE, DONE, DROP, FIRST_DELAY, startSession };
