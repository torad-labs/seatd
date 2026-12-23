import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import type { AgentAnswer, AgyConnection, JsonRecord, SubagentWatchPort } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * The scene of the stop cases where a connection is replaced (`acp-session-stop-connection.service.test.ts`,
 * `acp-session-stop-subagent-connection.service.test.ts`): a session over scripted agents it starts in order, as when
 * its `agy` dies and the conversation is resumed in a new one. Only the agents are fakes.
 */

const ARGV = ["--model=claude-antigravity--gem-4-neon"];
/** A subagent stop given this long answers a subagent `agy` has not ended as not confirmed, at once. */
const UNCONFIRMED_AT_ONCE_MS = 20;
/** What a subagent stop says once its cancel was sent and `agy` has not told the subagent's end. */
const STOP_NOT_CONFIRMED =
  "stop_task: the subagent's cancellation was requested and agy has not confirmed its end yet, " +
  "so it stays listed until it ends";

function stopLine(requestId: string, taskId: string): JsonRecord {
  return controlLine(
    requestId,
    wireObject([
      ["subtype", "stop_task"],
      ["task_id", taskId],
    ]),
  );
}

function repliesTo(emitted: readonly JsonRecord[], requestId: string): readonly JsonRecord[] {
  return emitted.filter((line) => findControlReply([line], requestId) !== undefined);
}

function endsOf(emitted: readonly JsonRecord[], taskId: string): readonly unknown[] {
  return emitted
    .filter((line) => line.subtype === "task_notification" && line.task_id === taskId)
    .map((line) => line.status);
}

interface Turn {
  /** What the agent does when asked a prompt: say what the turn did, then hold it open until `end`. */
  readonly updates: readonly AgyNews[];
  readonly end: Promise<AgentAnswer>;
}

/** An `agy` that opens each prompt with its updates and leaves the turn to `end`. It witnesses no launch. */
function openingAgy(turn: Turn): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      for (const update of turn.updates) {
        self.emit(update);
      }
      return await turn.end;
    }
    return { kind: "result", result: {} };
  });
}

interface Replaced {
  readonly harness: SessionHarness;
  say(text: string): void;
  ask(request: JsonRecord): void;
  /** Ends the input and the session. */
  finish(): Promise<void>;
}

function harnessOver(
  agy: FakeAgy,
  options: { readonly subagentWatch: SubagentWatchPort | undefined; readonly argv: readonly string[] },
): SessionHarness {
  const { argv, subagentWatch } = options;
  if (subagentWatch === undefined) {
    return createSessionHarness({ argv, agy });
  }
  return createSessionHarness({ argv, agy, subagentWatch });
}

interface SessionOptions {
  /** Desktop's launch (`--resume=<id>` opens a conversation that is not new). */
  readonly argv?: readonly string[];
  /** How long a subagent stop waits for `agy` to tell the subagent's end; no time to speak of, unless given. */
  readonly stopConfirmMs?: number;
}

/** A session whose connections are `agents` in the order it starts them, as when its `agy` dies and it resumes. */
function sessionOver(
  agents: readonly FakeAgy[],
  subagentWatch?: SubagentWatchPort,
  options: SessionOptions = {},
): Replaced {
  const [first] = agents;
  if (first === undefined) {
    throw new Error("a session needs an agent");
  }
  const harness = harnessOver(first, { subagentWatch, argv: options.argv ?? ARGV });
  let started = 0;
  const deps = {
    ...harness.deps,
    stopConfirmMs: options.stopConfirmMs ?? UNCONFIRMED_AT_ONCE_MS,
    startAgy: (): { readonly connection: AgyConnection | undefined; readonly reason: string } => {
      const agent = agents[Math.min(started, agents.length - 1)];
      started += 1;
      return { connection: agent?.connection, reason: "" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  let said = 0;
  const replaced: Replaced = {
    harness,
    say: (text: string): void => {
      said += 1;
      stdin.push({ type: "user", uuid: `u-${said}`, message: { role: "user", content: text } });
    },
    ask: (request: JsonRecord): void => stdin.push(request),
    finish: async (): Promise<void> => {
      stdin.end();
      await running;
    },
  };
  return replaced;
}

function resultsOf(emitted: readonly JsonRecord[]): number {
  return emitted.filter((line) => line.type === "result").length;
}

function cancelsOf(agent: FakeAgy): readonly unknown[] {
  return agent.calls.filter((call) => call.method === "stopSubagent").map((call) => call.params.sessionId);
}

export type { Replaced, Turn };
export {
  cancelsOf,
  endsOf,
  openingAgy,
  repliesTo,
  resultsOf,
  STOP_NOT_CONFIRMED,
  sessionOver,
  stopLine,
  UNCONFIRMED_AT_ONCE_MS,
};
