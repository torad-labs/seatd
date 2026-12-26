import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { agysIn, type FakeAgy, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { own, ownFolder } from "./_acp-owned-processes.ts";
import { connectionsOver, resumedOver, type SceneConnection } from "./_acp-reconnect-connections.ts";
import { heldStates, type StateHold } from "./_acp-reconnect-holds.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpSessionDeps,
  AgyNews,
  JsonRecord,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
} from "./acp.types.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The scene of the connection-replacement cases (`acp-launch-reconnect.adapter.integration.test.ts`): a real session
 * on real connections to a stand-in `agy` (`_acp-fake-agy.adapter.ts`), which is killed and opened again under the same
 * conversation. Each connection's witness is the real one; the scene only remembers the order they were made in. The
 * hooks of `agy` are answered by the session, which lets every call run. What else `agy` tells of its calls is the
 * test's to say (`agySays`), so an answer can come late, or a call be shown before its hook is asked.
 *
 * The scene owns each `agy` through its connection, from the moment the connection is made: none is ended by a pid it
 * wrote or a name it has, and once the scene is over it starts no other.
 */

const CONVERSATION = "agy-1";
const OPEN_CALL = "call-b";
const COMMAND = "echo ready; exec sleep 30";

/** What a transcript watch of the scene does when it is stopped. */
function nothing(): void {
  // The test is the transcript: there is nothing to stop.
}

interface ReconnectScene {
  /** The runtime folder the scene's translators are given. */
  readonly root: string;
  /** The witnesses the session's connections were given, in the order they started. */
  readonly witnesses: readonly LaunchWitness[];
  readonly emitted: readonly JsonRecord[];
  /** True once the scene's `agy`s are ended and its folders closed: what a test waits for will not come. */
  isOver(): boolean;
  /** How many `agy` connections the session has opened so far. */
  agysStarted(): number;
  /** The person says something, and `agy` has begun the turn it opens. */
  begin(text: string): Promise<void>;
  /** `agy` ends its turn by itself, and Desktop is given the result. */
  endTurn(): Promise<void>;
  /** The `agy` started last, to be cued. */
  agy(): Promise<FakeAgy>;
  /** The newest connection's `agy` tells `news`. */
  agySays(news: AgyNews): void;
  /** `agy`'s transcript gains `step`, read by the watch of the connection now open. */
  transcriptSays(step: WakeupTranscriptStep): void;
  /** The `agy` of the `index`th connection dies, as it does when it crashes: no call's end comes. */
  crashAgy(index: number): void;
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
   * session and is told by it. Its connections are the scene's too, counted after the ones opened before.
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

async function newestAgyIn(root: string): Promise<FakeAgy> {
  const newest = (await agysIn(root)).at(-1);
  if (newest === undefined) {
    throw new Error("no agy runs");
  }
  return newest;
}

function resultsIn(emitted: readonly JsonRecord[]): number {
  return emitted.filter((line) => line.type === "result").length;
}

/** What the scene's tests drive: the session's input and answers, and what `agy` does. */
function sceneOver(options: {
  readonly handedOver: ReconnectScene["handedOver"];
  readonly resumed: ReconnectScene["resumed"];
  readonly root: string;
  readonly made: readonly LaunchWitness[];
  readonly connections: readonly SceneConnection[];
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly transcriptSays: ReconnectScene["transcriptSays"];
  readonly logs: readonly string[];
  readonly holdStateOf: ReconnectScene["holdStateOf"];
  isOver(): boolean;
}): ReconnectScene {
  const { root, made, connections, harness, stdin } = options;
  let requests = 0;
  const say = (text: string): void => {
    stdin.push({ type: "user", uuid: `u-${requests}`, message: { role: "user", content: text } });
    requests += 1;
  };
  const control = async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the reply to ${id}`);
    return findControlReply(harness.emitted, id);
  };
  const agy = (): Promise<FakeAgy> => newestAgyIn(root);
  return {
    agy,
    witnesses: made,
    root: options.root,
    emitted: harness.emitted,
    isOver: options.isOver,
    transcriptSays: options.transcriptSays,
    logs: options.logs,
    holdStateOf: options.holdStateOf,
    handedOver: options.handedOver,
    resumed: options.resumed,
    agysStarted: (): number => connections.length,
    crashAgy: (index: number): void => {
      const kill = connections[index]?.connection.kill;
      if (kill === undefined) {
        throw new Error(`no agy number ${index} was started`);
      }
      kill();
    },
    agySays: (news: AgyNews): void => {
      const newest = connections.at(-1);
      if (newest === undefined) {
        throw new Error("no agy was started");
      }
      newest.says(news);
    },
    begin: async (text: string): Promise<void> => {
      const given = (await messagesGivenIn(root)).length;
      say(text);
      await waitUntil(async () => (await messagesGivenIn(root)).length > given, "agy beginning the turn");
    },
    endTurn: async (): Promise<void> => {
      const results = resultsIn(harness.emitted);
      await (await agy()).cue({ cue: "endTurn" });
      await waitUntil(() => resultsIn(harness.emitted) > results, "the turn's result");
    },
    say,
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
    argv: ["--model=claude-antigravity--gem-4-neon", "--permission-mode=bypassPermissions"],
    agy: createFakeAgy(() => ({ kind: "result", result: {} })),
    wakeupWatch: {
      watch: (watched: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        readers.push(watched.onStep);
        return { resumeFromEnd: () => Promise.resolve(), stop: nothing };
      },
    },
  });
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const held = heldStates(over.witnesses.carried);
  const deps = {
    ...harness.deps,
    cwd: over.cwd,
    ...edges,
    log,
    startAgy: over.startAgy,
    carriedLaunches: held.carried,
  };
  const running = runAgyDesktop(deps, stdin.iterable);
  const transcriptSays = (step: WakeupTranscriptStep): void => readers.at(-1)?.(step);
  return { harness, running, said: { transcriptSays, logs, holdStateOf: held.hold } };
}

/** How a scene differs from the plain one. */
interface SceneOptions {
  /** The scene's translator holds its folders by no lease, as on a host that has none to give. */
  readonly isUnleased?: boolean;
  /** Edges the scene's own session is given beside its own (`_acp-reconnect-schedules.ts`). */
  readonly deps?: Partial<AcpSessionDeps>;
}

/** What a scene has made and must end: its sessions' inputs and runs, its connections to `agy` and its translators. */
interface Stage {
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly inputs: ReturnType<typeof createLineStream>[];
  readonly sessions: Promise<unknown>[];
  readonly connections: SceneConnection[];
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
    note: (connection: SceneConnection): void => {
      stage.connections.push(connection);
    },
  };
  const place = { root: stage.root, env: stage.env, conversation: CONVERSATION };
  const over = await connectionsOver({ ...place, isUnleased: how.isUnleased }, ownership);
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
 * file's `afterAll` ends each `agy` the sessions started, their inputs, the witnesses and the folder.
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
    // A turn left open ends with its `agy`, which ends the session's wait on it.
    for (const { connection } of stage.connections) {
      connection.close();
    }
    for (const input of stage.inputs) {
      input.end();
    }
  });
  try {
    await Bun.$`mkdir -p ${root}/project`.quiet();
    await body(await sceneOn(stage, how));
  } finally {
    endProcesses();
    await Promise.all(stage.sessions);
    endWitnesses();
    endFolder();
  }
}

export type { ReconnectScene };
export { COMMAND, CONVERSATION, inReconnectScene, newestAgyIn, OPEN_CALL, runtimeEnvOf };
