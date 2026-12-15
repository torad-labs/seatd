import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
} from "./_acp-fake.ts";
import { own, ownFolder } from "./_acp-owned-processes.ts";
import { writeAgent } from "./_acp-reconnect-agent.ts";
import { connectionsOver, resumedOver } from "./_acp-reconnect-connections.ts";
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
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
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
  /** The runtime folder the scene's translators are given. */
  readonly root: string;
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
  /** A control request of Desktop's, and its answer. */
  control(requestId: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  /** What the session logged, a line each. */
  readonly logs: readonly string[];
  /** Holds back what is found of the row's carried command (`_acp-reconnect-holds.ts`). */
  holdStateOf(rowId: string): StateHold;
  /** The scene's translator lets its folders go, as one that exits does, and a later one of its session has them. */
  handedOver(): Promise<ConnectionWitnesses>;
  /**
   * That later translator with a session of its own, as a resumed launcher starts one: what Desktop asks of that
   * session and is told by it. Its agents are the scene's too, counted after the ones started before.
   */
  resumed(): Promise<ReconnectScene>;
}

/** The translator's environment in the scene: the folders its witnesses are made in, and the PATH it finds `bash` on. */
function runtimeEnvOf(root: string): Record<string, string> {
  return Object.fromEntries([
    ["HOME", root],
    ["XDG_RUNTIME_DIR", root],
    ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
  ]);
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
  readonly handedOver: ReconnectScene["handedOver"];
  readonly resumed: ReconnectScene["resumed"];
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
  const control = async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the reply to ${id}`);
    return findControlReply(harness.emitted, id);
  };
  return {
    witnesses: made,
    root: options.root,
    emitted: harness.emitted,
    isOver: options.isOver,
    transcriptSays: options.transcriptSays,
    logs: options.logs,
    holdStateOf: options.holdStateOf,
    handedOver: options.handedOver,
    resumed: options.resumed,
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
    stop: (taskId: string, requestId?: string): Promise<JsonRecord | undefined> => {
      const request = wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskId],
      ]);
      return control(requestId ?? `stop-${taskId}`, request);
    },
    control,
  };
}

/** The scene's session over those connections, with its log, its transcript's edge and its hold on what is found. */
function sessionOver(
  over: Awaited<ReturnType<typeof connectionsOver>>,
  stdin: ReturnType<typeof createLineStream>,
  edges: Partial<AcpSessionDeps> = {},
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
  const deps = { ...harness.deps, ...edges, log, startAgy: over.startAgy, carriedLaunches: held.carried };
  const running = runAcpSession(deps, stdin.iterable);
  const transcriptSays = (step: WakeupTranscriptStep): void => readers.at(-1)?.(step);
  return { harness, running, said: { transcriptSays, logs, holdStateOf: held.hold } };
}

/** How a scene differs from the plain one. */
interface SceneOptions {
  /** The scene's translator holds its folders by no lease, as on a host that has none to give. */
  readonly isUnleased?: boolean;
  /** The scene's translator witnesses no launch, so none of its connections has a witness. */
  readonly isOff?: boolean;
  /** Edges the scene's own session is given beside its own (`_acp-reconnect-schedules.ts`). */
  readonly deps?: Partial<AcpSessionDeps>;
}

/** What a scene has made and must end: its sessions' inputs and runs, its agents' connections and its translators. */
interface Stage {
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly inputs: ReturnType<typeof createLineStream>[];
  readonly sessions: Promise<unknown>[];
  readonly connections: AcpConnection[];
  readonly translators: ConnectionWitnesses[];
  isOver: boolean;
}

/**
 * The scene's own session on its own translator, from which a test asks for the later translator of the same session
 * (`handedOver`) or for that translator with a session of its own (`resumed`).
 */
async function sceneOn(stage: Stage, how: SceneOptions): Promise<ReconnectScene> {
  const ownership = {
    isOver: (): boolean => stage.isOver,
    note: (connection: AcpConnection): void => {
      stage.connections.push(connection);
    },
  };
  const place = { root: stage.root, env: stage.env };
  const over = await connectionsOver({ ...place, isUnleased: how.isUnleased, isOff: how.isOff }, ownership);
  stage.translators.push(over.witnesses);
  const handedOver = async (): Promise<ConnectionWitnesses> => {
    const later = await resumedOver(stage.env, over.witnesses);
    stage.translators.push(later);
    return later;
  };
  const sceneOf = (made: typeof over, again: ReconnectScene["resumed"]): ReconnectScene => {
    const stdin = createLineStream();
    stage.inputs.push(stdin);
    const session = sessionOver(made, stdin, how.deps);
    stage.sessions.push(session.running);
    const { root, connections } = stage;
    const drive = { root, made: made.made, connections, harness: session.harness, stdin, ...session.said };
    return sceneOver({ ...drive, handedOver, resumed: again, isOver: ownership.isOver });
  };
  const resumed = async (): Promise<ReconnectScene> =>
    sceneOf(await connectionsOver({ ...place, witnesses: await handedOver() }, ownership), resumed);
  return sceneOf(over, resumed);
}

/**
 * Runs `body` in a scene. The scene's folder, its witnesses and its sessions are registered before any is made, in
 * the order they must end (`_acp-owned-processes.ts`), so a test the runner timed out at any point leaves nothing: the
 * file's `afterAll` ends the agents the sessions started, their inputs, the witnesses and the folder.
 */
async function inReconnectScene(
  body: (scene: ReconnectScene) => Promise<void>,
  how: SceneOptions = {},
): Promise<void> {
  const root = `/tmp/acpr.${crypto.randomUUID()}`;
  const stage: Stage = {
    root,
    env: runtimeEnvOf(root),
    inputs: [],
    sessions: [],
    connections: [],
    translators: [],
    isOver: false,
  };
  const endFolder = ownFolder(root);
  const endWitnesses = own(() => {
    for (const translator of stage.translators) {
      translator.closeAll();
    }
  });
  const endProcesses = own(() => {
    stage.isOver = true;
    // A turn left open ends with its agent, which ends the session's wait on it.
    for (const connection of stage.connections) {
      connection.close();
    }
    for (const input of stage.inputs) {
      input.end();
    }
  });
  try {
    const agent = { conversation: CONVERSATION, openCall: OPEN_CALL, command: COMMAND };
    await writeAgent(root, { ...agent, crashMethod: CRASH_METHOD, sayMethod: SAY_METHOD });
    await body(await sceneOn(stage, how));
  } finally {
    endProcesses();
    await Promise.all(stage.sessions);
    endWitnesses();
    endFolder();
  }
}

export type { ReconnectScene };
export { COMMAND, CONVERSATION, inReconnectScene, OPEN_CALL, runtimeEnvOf };
