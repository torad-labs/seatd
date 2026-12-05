import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
} from "./_acp-fake.ts";
import type { AcpAnswer, AcpConnection, JsonRecord, SubagentWatchPort } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { ConnectionLaunches } from "./acp-session-deps.types.ts";

/*
 * The scene of the stop cases where a connection is replaced (`acp-session-stop-connection.service.test.ts`,
 * `acp-session-stop-subagent-connection.service.test.ts`): a session over scripted agents it starts in order, as when
 * its `agy` dies and the conversation is resumed in a new one. Only the agents are fakes.
 */

const ARGV = ["--model=claude-antigravity--gem-4-neon"];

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
  readonly updates: readonly JsonRecord[];
  readonly end: Promise<AcpAnswer>;
}

/** An `agy` that opens each prompt with its updates and leaves the turn to `end`; `launches` answers command stops. */
function openingAgy(turn: Turn, launches?: ConnectionLaunches): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      for (const update of turn.updates) {
        self.emit(update);
      }
      return await turn.end;
    }
    return { kind: "result", result: {} };
  }, launches);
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

/**
 * A session whose connections are `agents` in the order it starts them, as when its `agy` dies and it resumes;
 * `argv` is Desktop's launch (`--resume=<id>` opens a conversation that is not new).
 */
function sessionOver(
  agents: readonly FakeAgy[],
  subagentWatch?: SubagentWatchPort,
  argv: readonly string[] = ARGV,
): Replaced {
  const [first] = agents;
  if (first === undefined) {
    throw new Error("a session needs an agent");
  }
  const harness = harnessOver(first, { subagentWatch, argv });
  let started = 0;
  const deps = {
    ...harness.deps,
    startAgy: (): Promise<{ readonly connection: AcpConnection | undefined; readonly reason: string }> => {
      const agent = agents[Math.min(started, agents.length - 1)];
      started += 1;
      return Promise.resolve({ connection: agent?.connection, reason: "" });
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
  return agent.calls.filter((call) => call.method === "session/cancel").map((call) => call.params.sessionId);
}

export type { Replaced, Turn };
export { cancelsOf, endsOf, openingAgy, repliesTo, resultsOf, sessionOver, stopLine };
