import { hostProcesses } from "../composition/platform.ts";
import { requestBodyForSubtype } from "./_acp-conformance-helpers.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  taskRowId,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { here } from "./_acp-launch-stops-scene.ts";
import {
  inScene,
  isProcessRunning,
  type Launched,
  launchCall,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { ConnectionLaunches } from "./acp-session-deps.types.ts";

/*
 * The conformance suite's sweep of every app->CLI control subtype through one session
 * (`acp-protocol-conformance.integration.test.ts`). `agy`'s side of the wire is the fake at the edge. The command the
 * swept `stop_task` names is real: a shell started as `agy` starts one, through the hook and the shim, which the
 * connection's own stop must find, signal and see end before it may answer success.
 */

const SYNTHETIC_PID = 4242;
const LIVE_CALL = "task-live-1";
const LIVE_COMMAND = "sleep 30";
/** A stop given this long always sees a command end that does end, and answers as soon as it has. */
const UNTIL_SEEN_MS = 60_000;

interface SentControl {
  readonly id: string;
  readonly subtype: string;
}

interface TierSweep {
  readonly initPayload: JsonRecord | undefined;
  readonly emitted: readonly JsonRecord[];
  readonly transcriptLines: readonly string[];
  /** How the shell of the swept task's command ended, and whether a command alike beside it still runs. */
  readonly stopped: { readonly signal: Launched["signalCode"]; readonly isNeighbourRunning: boolean };
  readonly agyMethods: readonly string[];
  readonly invalidWaitingReply: JsonRecord | undefined;
  readonly sent: readonly SentControl[];
}

interface SweepSession {
  readonly agy: ReturnType<typeof createFakeAgy>;
  readonly harness: SessionHarness;
  readonly transcript: ReturnType<typeof createFakeWakeupWatch>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly session: Promise<void>;
}

/** The session of the sweep; its connection reads the witness's bindings, as one `agy` was started under does. */
function createSweepSession(launches: ConnectionLaunches, witnessDir: string): SweepSession {
  const served = createFakeAgy((method: string): AcpAnswer => {
    if (method === "initialize") {
      return { kind: "result", result: { agentCapabilities: {} } };
    }
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  }, launches);
  const bindings = launchBindingsOf({ dir: witnessDir }, (): void => undefined);
  const agy = { ...served, connection: { ...served.connection, bindings } };
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model", "claude-antigravity--gem-4-neon", "--output-format", "stream-json"],
    agy,
    wakeupWatch: transcript.port,
  });
  const stdin = createLineStream();
  const session = runAcpSession({ ...harness.deps, pid: SYNTHETIC_PID }, stdin.iterable);
  return { agy, harness, transcript, stdin, session };
}

/** Sends one control and waits for its answer. */
async function answered(world: SweepSession, sent: SentControl): Promise<SentControl> {
  world.stdin.push(controlLine(sent.id, requestBodyForSubtype(sent.subtype)));
  await waitUntil(() => findControlReply(world.harness.emitted, sent.id) !== undefined);
  return sent;
}

/** `agy` runs the live command as a call of a turn of its own; the row Desktop then names to stop it. */
async function liveTaskRow(world: SweepSession): Promise<string> {
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: LIVE_CALL,
      name: "run_command",
      title: "run_command",
      kind: "execute",
      rawInput: wireObject([["CommandLine", LIVE_COMMAND]]),
    }),
  );
  // ACP alone opens no turn: `agy`'s transcript then records the call, which opens the turn the call is drawn in.
  await linesRead();
  const call = { name: "run_command", input: wireObject([["CommandLine", LIVE_COMMAND]]) };
  world.transcript.emit({ kind: "planner", thinking: "", content: "", toolCalls: [call], usage: undefined });
  await waitUntil(() =>
    world.harness.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === LIVE_CALL),
  );
  return taskRowId(world.harness.emitted, LIVE_CALL);
}

/** Sends every other subtype, and one the contract does not know, against the live task; resolves once all answered. */
async function sweepRest(
  world: SweepSession,
  subtypes: readonly string[],
  first: readonly SentControl[],
): Promise<readonly SentControl[]> {
  const taskId = await liveTaskRow(world);
  const sent = [...first];
  const done = new Set(first.map((entry) => entry.subtype));
  const others = [...subtypes.filter((subtype) => !done.has(subtype)), "future_desktop_control"];
  for (const [index, subtype] of others.entries()) {
    const id = `conformance-${index + first.length}-${subtype}`;
    sent.push({ id, subtype });
    world.stdin.push(controlLine(id, requestBodyForSubtype(subtype, { taskId })));
  }
  world.stdin.push(controlLine("invalid-waiting", { subtype: "set_message_waiting" }));
  await waitUntil(
    () =>
      sent.every((entry) => findControlReply(world.harness.emitted, entry.id) !== undefined) &&
      findControlReply(world.harness.emitted, "invalid-waiting") !== undefined,
  );
  return sent;
}

async function sweepIn(scene: Scene, subtypes: readonly string[]): Promise<TierSweep> {
  const launches = witnessLaunchesOf({
    witnessDir: scene.witness.dir,
    facts: hostProcesses,
    origin: scene.witness.origin,
    host: here(),
    observeMs: UNTIL_SEEN_MS,
  });
  const world = createSweepSession(launches, scene.witness.dir);
  // The swept task's command as `agy` starts it, and one alike that no stop names.
  const shell = await launchCall(scene, { callId: LIVE_CALL, command: LIVE_COMMAND });
  const neighbour = await launchCall(scene, { callId: "task-live-2", command: LIVE_COMMAND });
  const init = await answered(world, { id: "conformance-0-initialize", subtype: "initialize" });
  const interrupt = await answered(world, { id: "conformance-1-interrupt", subtype: "interrupt" });
  const sent = await sweepRest(world, subtypes, [init, interrupt]);
  world.stdin.end();
  await world.session;
  launches.close();
  // A shell no stop reached ends by itself when its command does, and is then seen to have ended unsignalled.
  await shell.exited;
  const { emitted } = world.harness;
  return {
    initPayload: recordField(recordField(findControlReply(emitted, init.id), "response"), "response"),
    emitted,
    transcriptLines: world.harness.transcriptLines,
    stopped: { signal: shell.signalCode, isNeighbourRunning: isProcessRunning(neighbour.pid) },
    agyMethods: world.agy.calls.map((call) => `${call.method}:${stringField(call.params, "configId") ?? ""}`),
    invalidWaitingReply: findControlReply(emitted, "invalid-waiting"),
    sent,
  };
}

/** Sweeps `subtypes` through one session whose live command is a real shell under a witness of the sweep's own. */
async function runAcpTierSweep(subtypes: readonly string[]): Promise<TierSweep> {
  const sweeps: TierSweep[] = [];
  await inScene({ isScheduleDenied: false }, async (scene) => {
    sweeps.push(await sweepIn(scene, subtypes));
  });
  const [sweep] = sweeps;
  if (sweep === undefined) {
    throw new Error("the sweep did not run");
  }
  return sweep;
}

export { runAcpTierSweep, SYNTHETIC_PID };
