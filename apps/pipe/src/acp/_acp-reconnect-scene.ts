import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
} from "./_acp-fake.ts";
import { own, ownFolder } from "./_acp-owned-processes.ts";
import { agentScript } from "./_acp-reconnect-agent.ts";
import { heldStates, type StateHold } from "./_acp-reconnect-holds.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpConnection,
  AcpSessionDeps,
  JsonRecord,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
} from "./acp.types.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene of the connection-replacement cases (`acp-launch-reconnect.adapter.integration.test.ts`): a real session
 * on real connections to a scripted `agy` (`_acp-reconnect-agent.ts`), which is killed and opened again under the
 * same conversation. Each connection's witness is the real one; the scene only remembers the order they were made
 * in.
 *
 * The scene owns each agent through its connection, from the moment the connection is made: no agent is found by a
 * pid it wrote or a name it has, and once the scene is over it starts no other.
 */

const CONVERSATION = "agy-1";
const OPEN_CALL = "call-b";
const COMMAND = "echo ready; exec sleep 30";
const CRASH_METHOD = "fixture/crash";
const SAY_METHOD = "fixture/say";

/** What a transcript watch of the scene does when it is paused or stopped. */
function nothing(): void {
  // The test is the transcript: there is nothing to pause or stop.
}

interface ReconnectScene {
  /** The witnesses the session's connections were given, in the order they started. */
  readonly witnesses: readonly LaunchWitness[];
  readonly emitted: readonly JsonRecord[];
  /** True once the scene's agents are ended and its folders closed: what a test waits for will not come. */
  isOver(): boolean;
  /** How many agents the session has started so far. */
  agentsStarted(): number;
  /** Everything the agents were sent. */
  wire(): Promise<string>;
  /** Leaves the next prompt open on a `run_command` call, as `agy` does while a command runs. */
  leaveNextPromptOpen(): Promise<void>;
  /** The agent most recently started sends `update` as one of its session updates, with no request to answer. */
  agentSays(update: JsonRecord): Promise<void>;
  /** `agy`'s transcript gains `step`, read by the watch of the connection now open. */
  transcriptSays(step: WakeupTranscriptStep): void;
  /** The `index`th agent started dies, as `agy` does when it crashes: its ACP stream ends and no call's end comes. */
  crashAgent(index: number): void;
  say(text: string): void;
  /** Desktop's `stop_task` of a row, and its answer; `requestId` tells a second request of one row from the first. */
  stop(taskId: string, requestId?: string): Promise<JsonRecord | undefined>;
  /** What the session logged, a line each. */
  readonly logs: readonly string[];
  /** Holds back what is found of the row's carried command (`_acp-reconnect-holds.ts`). */
  holdStateOf(rowId: string): StateHold;
}

/** The translator's environment in the scene: the folders its witnesses are made in, and the PATH it finds `bash` on. */
function runtimeEnvOf(root: string): Record<string, string> {
  return Object.fromEntries([
    ["HOME", root],
    ["XDG_RUNTIME_DIR", root],
    ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
  ]);
}

/** What the scene has started and must end: each agent's connection, owned from the tick that made it. */
interface Ownership {
  isOver(): boolean;
  note(connection: AcpConnection): void;
}

/** The real hook edges over the scripted agent, each connection's witness the real one and noted as it is made. */
async function connectionsOver(
  root: string,
  ownership: Ownership,
): Promise<{
  readonly startAgy: AcpSessionDeps["startAgy"];
  readonly made: LaunchWitness[];
  readonly witnesses: ConnectionWitnesses;
}> {
  const env = runtimeEnvOf(root);
  const real = createConnectionWitnesses({ env, isScheduleDenied: false, log: (): void => undefined });
  const made: LaunchWitness[] = [];
  const witnesses: ConnectionWitnesses = {
    ...real,
    start: (childEnv?: Readonly<Record<string, string | undefined>>): LaunchWitness | undefined => {
      const witness = real.start(childEnv);
      if (witness !== undefined) {
        made.push(witness);
      }
      return witness;
    },
  };
  const bridge = {
    ...parseAcpBridgeConfig(["--acp-bin", `${root}/agent`, "--acp-add-dir-flag=--add-dir"], root),
    hasLaunchWitness: true,
  };
  const edges = await hookEdgesOf({
    bridge,
    cwd: `${root}/project`,
    env,
    configDir: undefined,
    transcriptPathOf: (): undefined => undefined,
    log: (): void => undefined,
    resolve: (path: string): Promise<string | undefined> => Promise.resolve(path),
    witnesses,
  });
  const startAgy: AcpSessionDeps["startAgy"] = (...args: Parameters<AcpSessionDeps["startAgy"]>) => {
    if (ownership.isOver()) {
      return Promise.resolve({ connection: undefined, reason: "the scene is over" });
    }
    // The agent is spawned inside this call, and `then` of a settled promise runs in the next microtask, before the
    // runner can run a timer: no timeout falls between the process existing and the scene owning it.
    return edges.startAgy(...args).then((result) => {
      if (result.connection !== undefined) {
        ownership.note(result.connection);
      }
      return result;
    });
  };
  return { startAgy, made, witnesses };
}

/** What a scripted agent wrote to `path`; nothing before it wrote anything. */
async function textOf(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return "";
  }
  return await file.text();
}

/** What the scene's tests drive: the session's input and answers, and the scripted agents' wire. */
function sceneOver(options: {
  readonly root: string;
  readonly made: readonly LaunchWitness[];
  readonly connections: readonly AcpConnection[];
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly transcriptSays: ReconnectScene["transcriptSays"];
  readonly logs: readonly string[];
  readonly holdStateOf: ReconnectScene["holdStateOf"];
  isOver(): boolean;
}): ReconnectScene {
  const { root, made, connections, harness, stdin } = options;
  let requests = 0;
  return {
    witnesses: made,
    emitted: harness.emitted,
    isOver: options.isOver,
    transcriptSays: options.transcriptSays,
    logs: options.logs,
    holdStateOf: options.holdStateOf,
    agentsStarted: (): number => connections.length,
    crashAgent: (index: number): void => {
      const connection = connections[index];
      if (connection === undefined) {
        throw new Error(`no agent number ${index} was started`);
      }
      connection.post(CRASH_METHOD, {});
    },
    wire: (): Promise<string> => textOf(`${root}/wire`),
    agentSays: async (update: JsonRecord): Promise<void> => {
      const connection = connections.at(-1);
      if (connection === undefined) {
        throw new Error("no agent was started");
      }
      await Bun.write(`${root}/say`, `${JSON.stringify(update)}\n`);
      connection.notify(SAY_METHOD, {});
    },
    leaveNextPromptOpen: async (): Promise<void> => {
      await Bun.write(`${root}/open-turn`, "");
    },
    say: (text: string): void => {
      stdin.push({ type: "user", uuid: `u-${requests}`, message: { role: "user", content: text } });
      requests += 1;
    },
    stop: async (taskId: string, requestId?: string): Promise<JsonRecord | undefined> => {
      const id = requestId ?? `stop-${taskId}`;
      const request = wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskId],
      ]);
      stdin.push(controlLine(id, request));
      await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the reply to ${id}`);
      return findControlReply(harness.emitted, id);
    },
  };
}

/** The scene's session over those connections, with its log, its transcript's edge and its hold on what is found. */
function sessionOver(
  over: Awaited<ReturnType<typeof connectionsOver>>,
  stdin: ReturnType<typeof createLineStream>,
): {
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly running: Promise<unknown>;
  readonly said: Pick<ReconnectScene, "transcriptSays" | "logs" | "holdStateOf">;
} {
  // The transcript is the edge: each connection's watch is handed the steps a test says `agy` wrote.
  const readers: ((step: WakeupTranscriptStep) => void)[] = [];
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createFakeAgy(() => ({ kind: "result", result: {} })),
    wakeupWatch: {
      watch: (watched: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        readers.push(watched.onStep);
        return { pause: nothing, resumeFromEnd: () => Promise.resolve(), stop: nothing };
      },
    },
  });
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const held = heldStates(over.witnesses.carried);
  const deps = { ...harness.deps, log, startAgy: over.startAgy, carriedLaunches: held.carried };
  const running = runAcpSession(deps, stdin.iterable);
  const transcriptSays = (step: WakeupTranscriptStep): void => readers.at(-1)?.(step);
  return { harness, running, said: { transcriptSays, logs, holdStateOf: held.hold } };
}

/**
 * Runs `body` in a scene. The scene's folder, its witnesses and its session are registered before any is made, in the
 * order they must end (`_acp-owned-processes.ts`), so a test the runner timed out at any point leaves nothing: the
 * file's `afterAll` ends the agents the session started, its input, the witnesses and the folder.
 */
async function inReconnectScene(body: (scene: ReconnectScene) => Promise<void>): Promise<void> {
  const root = `/tmp/acpr.${crypto.randomUUID()}`;
  const endFolder = ownFolder(root);
  const stdin = createLineStream();
  const connections: AcpConnection[] = [];
  let isOver = false;
  let witnesses: ConnectionWitnesses | undefined;
  const endWitnesses = own(() => witnesses?.closeAll());
  const endProcesses = own(() => {
    isOver = true;
    // A turn left open ends with its agent, which ends the session's wait on it.
    for (const connection of connections) {
      connection.close();
    }
    stdin.end();
  });
  let running: Promise<unknown> | undefined;
  try {
    await Bun.$`mkdir ${root}/project`.quiet();
    const agent = { conversation: CONVERSATION, openCall: OPEN_CALL, command: COMMAND };
    await Bun.write(
      `${root}/agent`,
      agentScript(root, { ...agent, crashMethod: CRASH_METHOD, sayMethod: SAY_METHOD }),
    );
    await Bun.$`chmod 700 ${root}/agent`.quiet();
    const over = await connectionsOver(root, {
      isOver: (): boolean => isOver,
      note: (connection: AcpConnection): void => {
        connections.push(connection);
      },
    });
    ({ witnesses } = over);
    const session = sessionOver(over, stdin);
    ({ running } = session);
    const { harness, said } = session;
    const isSceneOver = (): boolean => isOver;
    await body(
      sceneOver({ root, made: over.made, connections, harness, stdin, ...said, isOver: isSceneOver }),
    );
  } finally {
    endProcesses();
    await running;
    endWitnesses();
    endFolder();
  }
}

export type { ReconnectScene };
export { COMMAND, CONVERSATION, inReconnectScene, OPEN_CALL, runtimeEnvOf };
