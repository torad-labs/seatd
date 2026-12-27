import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { mcpCallLine, mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { ASKER, CHILD, desktopArgs, kept, NOW_MS, SWITCHES, TITLE } from "./_pipe-start-scene.ts";
import { callsOn, type SeenCall } from "./_pipe-start-seen.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { startArgsOf } from "./pipe-start-launch.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * The session that asks for another, driven through its whole launcher (docs/architecture.md section 2.1): its program
 * writes `ccd_session` calls, Claude Desktop reads what the launcher lets through and answers, and the new session's
 * launcher runs its own first step on the same records.
 */

const SESSION_SERVER = "ccd_session";
const MANAGEMENT_SERVER = "ccd_session_mgmt";
const STARTED_TEXT = `Started session "${TITLE}" (session_id: ${CHILD}). It runs on its own.`;

interface AskerScene {
  readonly program: FakeProcess;
  readonly host: Host;
  readonly store: StartRecordStore;
  /** What the launcher wrote on its standard error. */
  readonly said: readonly string[];
  /** Every line Desktop has read from the launcher. */
  seen(): readonly string[];
  /** The records kept at the moment Desktop read the first `start_session` call. */
  keptAtStartCall(): readonly string[] | undefined;
}

/** The program's `start_session` call, asking for a session by this scene's title unless `args` says otherwise. */
function startCall(requestId: string, args: Readonly<Record<string, unknown>> = {}): string {
  return mcpCallLine(requestId, SESSION_SERVER, "start_session", {
    initiation: "user_asked",
    title: TITLE,
    prompt: "Audit the start path and report.",
    ...args,
  });
}

/** The program's call that starts the card `taskId` by its id, as Desktop tells it to: no title, with `more`. */
function cardStartCall(
  requestId: string,
  taskId: string,
  more: Readonly<Record<string, unknown>> = {},
): string {
  return mcpCallLine(
    requestId,
    SESSION_SERVER,
    "start_session",
    Object.fromEntries([["proposal_id", taskId], ...Object.entries(more)]),
  );
}

function dismissCall(requestId: string, taskId: string): string {
  return mcpCallLine(requestId, SESSION_SERVER, "dismiss_task", Object.fromEntries([["task_id", taskId]]));
}

/** Desktop's answer to a tool that failed, saying `text`. */
function errorAnswer(requestId: string, text: string): string {
  const reply = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } };
  const response = Object.fromEntries([
    ["subtype", "success"],
    ["request_id", requestId],
    ["response", Object.fromEntries([["mcp_response", reply]])],
  ]);
  return JSON.stringify({ type: "control_response", response });
}

/** A control request of Desktop's own, such as `set_model`. */
function desktopControl(requestId: string, request: JsonObject): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", request],
    ]),
  );
}

/** The arguments of a call the launcher makes on the new session, with `more`. */
function onChild(more: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries([["session_id", CHILD], ...Object.entries(more)]);
}

/** The names `store` holds; none when it cannot say, as a store that fails cannot. */
function namesIn(store: StartRecordStore): readonly string[] {
  try {
    return store.names();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return [];
    }
    throw error;
  }
}

/** Desktop's answer to a direct start of the session `child`, titled `title`. */
function startedText(child: string, title: string = TITLE): string {
  return `Started session "${title}" (session_id: ${child}). It runs on its own.`;
}

/**
 * The new session's launcher takes its first step, as when Desktop starts the session `launch.child` under
 * `launch.title` on `model`: the arguments its program then starts by.
 */
async function launchChild(
  store: StartRecordStore,
  model: string,
  launch: {
    readonly child?: string;
    readonly title?: string;
    readonly effort?: string;
    /** Each pause the launcher takes while it waits for its caller is put here, in milliseconds. */
    readonly waited?: number[];
  } = {},
): Promise<readonly string[]> {
  const env = Object.fromEntries([
    ["CLAUDE_CODE_HOST_SESSION_ID", launch.child ?? CHILD],
    ["CLAUDE_CODE_SESSION_NAME", launch.title ?? TITLE],
  ]);
  const said: string[] = [];
  const deps = {
    env,
    err: (line: string): void => {
      said.push(line);
    },
    now: (): number => NOW_MS,
    sleep: (milliseconds: number): Promise<void> => {
      launch.waited?.push(milliseconds);
      return Bun.sleep(1);
    },
    startRecords: store,
  };
  const { effort } = launch;
  return await startArgsOf(deps, desktopArgs({ model, ...(effort !== undefined && { effort }) }));
}

/**
 * Desktop answers the start `requestId` naming the new session, and that session's launcher then takes its first
 * step as Desktop launched it on `model`: the arguments its program starts by.
 */
async function startAnswered(
  scene: AskerScene,
  requestId: string,
  launch: {
    readonly model: string;
    readonly effort?: string;
    readonly child?: string;
    readonly title?: string;
  },
): Promise<string> {
  const { child, title, model } = launch;
  scene.host.send(`${mcpReplyLine(requestId, startedText(child ?? CHILD, title))}\n`);
  await until(
    () => kept(scene.store, "a").length > 0 || kept(scene.store, "n").length === 0,
    "the caller's launcher read Desktop's answer",
  );
  return (await launchChild(scene.store, model, launch)).join(" ");
}

/** Desktop answers every call the launcher itself made on the session it manages, saying `text`. */
async function answerRecording(scene: AskerScene, count: number, text = "Done."): Promise<SeenCall[]> {
  await until(
    () => callsOn(scene.seen(), MANAGEMENT_SERVER).length === count,
    `Desktop asked to record ${count} setting(s)`,
  );
  const calls = callsOn(scene.seen(), MANAGEMENT_SERVER);
  scene.host.send(calls.map((call) => `${mcpReplyLine(call.requestId, text)}\n`).join(""));
  return calls;
}

/** Runs `body` beside the launcher of a session Desktop launched on `launch.model`, its program started. */
async function inAskerScene(
  launch: {
    readonly model: string;
    readonly effort?: string;
    readonly mode?: string;
    readonly store?: StartRecordStore;
  },
  body: (scene: AskerScene) => Promise<void>,
): Promise<void> {
  const args = desktopArgs(launch);
  const store = launch.store ?? createMemoryStartRecords();
  const plan = switchPlan(PROGRAM, args, { modelSwitches: SWITCHES });
  await inScene({ pipeSpawn: plan }, async ({ daemon, host, deps, lines }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: ASKER, bridge: pipeBindings.process.desktop });
    const decoder = new TextDecoder();
    let keptAtStartCall: readonly string[] | undefined;
    const bridge = desktop.deps.desktop;
    const askerDeps = {
      ...desktop.deps,
      startRecords: store,
      now: (): number => NOW_MS,
      ...(bridge !== undefined && {
        desktop: {
          ...bridge,
          write: (bytes: Uint8Array): void | Promise<void> => {
            if (keptAtStartCall === undefined && decoder.decode(bytes).includes('"start_session"')) {
              keptAtStartCall = namesIn(store);
            }
            return bridge.write(bytes);
          },
        },
      }),
    };
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), askerDeps);
    await until(() => host.started.length > 0 && daemon.reports().length > 0, "the asking program started");
    const [program] = host.started;
    if (program === undefined) {
      throw new Error("the asking session's program never started");
    }
    const scene = { program, host, store, said: lines, seen: desktop.seen };
    await body({ ...scene, keptAtStartCall: () => keptAtStartCall });
    for (const process of host.started) {
      process.end({ code: 0, signal: undefined });
    }
    await running;
  });
}

export type { AskerScene };
export {
  answerRecording,
  cardStartCall,
  desktopControl,
  dismissCall,
  errorAnswer,
  inAskerScene,
  launchChild,
  MANAGEMENT_SERVER,
  onChild,
  SESSION_SERVER,
  STARTED_TEXT,
  startAnswered,
  startCall,
  startedText,
};
