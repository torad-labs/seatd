import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { fakeHooks, type HookResponder } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AcpSessionMapping, AgentAnswer, JsonRecord } from "./acp.types.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene the Stop-during-a-reopen tests share: a session on the real translator whose each start of `agy` gives the
 * next `agy` of a list, with only the edges faked, and what Desktop and each `agy` were told.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const TURN_END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
/** What a prompt gets when the `agy` holding it is lost before the turn ends. */
const LOST: AgentAnswer = { kind: "ended" };

interface Outcome {
  readonly uuid: string | undefined;
  readonly isError: unknown;
  readonly stopReason: string | undefined;
}

function resultsOf(emitted: readonly JsonRecord[]): readonly Outcome[] {
  return emitted
    .filter((line) => line.type === "result")
    .map((line) => ({
      uuid: stringField(line, "user_message_uuid"),
      isError: line.is_error,
      stopReason: stringField(line, "stop_reason"),
    }));
}

function stopped(uuid: string): Outcome {
  return { uuid, isError: true, stopReason: "cancelled" };
}

function done(uuid: string): Outcome {
  return { uuid, isError: false, stopReason: "end_turn" };
}

/** The words of each prompt `agy` was given. */
function promptsOf(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

function methodsOf(agy: FakeAgy): readonly string[] {
  return agy.calls.map((call) => call.method);
}

/**
 * An `agy` that opens once `opens` lets it, answering the open with `opened`, and answers each prompt with what
 * `answer` gives for it, by its number from 1.
 */
function scriptedAgy(
  answer: (prompt: number) => Promise<AgentAnswer> | AgentAnswer,
  options: { readonly opens?: Promise<void>; readonly opened?: JsonRecord } = {},
): FakeAgy {
  let prompts = 0;
  return createFakeAgy(async (method) => {
    if (method === "open" || method === "reopen") {
      await options.opens;
      return { kind: "result", result: options.opened ?? ROSTER_RESULT };
    }
    if (method === "prompt") {
      prompts += 1;
      return await answer(prompts);
    }
    return { kind: "result", result: {} };
  });
}

/** Desktop's Stop, read and answered. */
async function pressStop(stdin: LineStream, harness: SessionHarness): Promise<void> {
  stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(harness.emitted, "stop-1") !== undefined, "the Stop answered");
}

const NOT_STARTED: AgentAnswer = { kind: "refused", message: "agy could not be started" };

/** An `agy` that cannot start, which shows once `fails` settles. */
function failingAgy(fails: Promise<void>): FakeAgy {
  return createFakeAgy(() => fails.then(() => NOT_STARTED));
}

interface ReopenScene {
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  /** Whether the session has started `agy` more than once. */
  hasStartedAgain(): boolean;
  /** Settles once the session starts `agy` for the second time. */
  readonly reopening: Promise<void>;
  /** Desktop's Stop, read and answered. */
  pressStop(): Promise<void>;
}

/**
 * A session whose starts of `agy` give `starts` in order, `first` sent at once. The first start is the harness's own,
 * so its `agy` connects the session's relayed servers as any does.
 */
function startReopenScene(
  starts: readonly [FakeAgy, ...FakeAgy[]],
  options: {
    readonly first: JsonRecord;
    readonly argv?: readonly string[];
    readonly existingTranscript?: string;
    readonly initialMappings?: ReadonlyMap<string, AcpSessionMapping>;
    /** The session's edges, where the scene changes any of them. */
    edgesOf?(deps: AcpSessionDeps): Partial<AcpSessionDeps>;
    /** The settings hooks the session runs, through the fake hook edge. */
    readonly hooks?: {
      readonly settings: JsonRecord;
      readonly answers?: Readonly<Record<string, HookResponder>>;
    };
  },
): ReopenScene {
  const [opener] = starts;
  const harness: SessionHarness = createSessionHarness({
    argv: options.argv ?? [MODEL_ARG],
    agy: opener,
    // Read again at each open, with what the session wrote since, as the file on disk is.
    existingTranscriptRef: {
      get current(): string | undefined {
        return [options.existingTranscript, ...harness.transcriptLines]
          .filter((line) => line !== undefined)
          .join("\n");
      },
    },
    ...(options.initialMappings !== undefined && { initialMappings: options.initialMappings }),
  });
  const reopening = Promise.withResolvers<void>();
  let count = 0;
  const deps: AcpSessionDeps = {
    ...harness.deps,
    ...options.edgesOf?.(harness.deps),
    ...(options.hooks !== undefined && {
      hooks: fakeHooks(hookTableOf(options.hooks.settings), {
        runs: [],
        removed: [],
        answers: options.hooks.answers,
      }),
    }),
    startAgy: (...args) => {
      const start = starts[count];
      count += 1;
      if (count === 1) {
        return harness.deps.startAgy(...args);
      }
      reopening.resolve();
      if (start === undefined) {
        throw new Error("the scene has no more agys to start");
      }
      return { connection: start.connection, reason: "" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(options.first);
  return {
    harness,
    stdin,
    running,
    hasStartedAgain: (): boolean => count > 1,
    reopening: reopening.promise,
    pressStop: (): Promise<void> => pressStop(stdin, harness),
  };
}

export type { ReopenScene };
export {
  CANCELLED,
  done,
  failingAgy,
  LOST,
  MODEL_ARG,
  methodsOf,
  pressStop,
  promptsOf,
  resultsOf,
  scriptedAgy,
  startReopenScene,
  stopped,
  TURN_END,
};
