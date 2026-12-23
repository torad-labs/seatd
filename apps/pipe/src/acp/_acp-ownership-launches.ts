import { commandAllowedBySession, commandCall, waitReady } from "./_acp-launch-witness-scene.ts";
import { countingCommand, SERVE } from "./_acp-ownership-agent.ts";
import { isOverForAgent } from "./_acp-ownership-agent-ops.ts";
import { namesIn } from "./_acp-ownership-evidence.ts";
import type { Call, ModelOp, Step } from "./_acp-ownership-model-ops.ts";
import {
  CALL_IDS,
  type Connection,
  newestUse,
  openConnection,
  type Run,
  skipped,
  type Use,
} from "./_acp-ownership-run.ts";
import { CONVERSATION } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";

/*
 * How a command is launched in a run of the ownership model (`_acp-ownership-model.ts`): `agy` asks its real hook about
 * the call, the session lets it run, and a real shell runs what the hook answers.
 */

/** The launch the witness recorded since `before`, when it recorded exactly one. */
async function recordedSince(dir: string, before: readonly string[]): Promise<string | undefined> {
  const named = await namesIn(`${dir}/launches`);
  const made = named.filter((name) => !(before.includes(name) || name.includes(".")));
  if (made.length === 1) {
    return made[0];
  }
  return undefined;
}

/**
 * The use the hook is asked about: `agy` draws a call as it asks its hook. It is the newest one while that is open and
 * has no launch. Otherwise it is the id's next: `agy` gives an id to one invocation, whose call is one launch, and a
 * use its turn ended over is asked about no more.
 */
function askedUse(run: Run, connection: Connection, callId: string): Use {
  const newest = newestUse(run, connection, callId);
  if (newest !== undefined && !isOverForAgent(newest) && !run.shells.some((shell) => shell.use === newest)) {
    return newest;
  }
  const drawn = { callId, connection, isAnswered: false, isCutOff: false, leftAt: undefined };
  const use: Use = { n: run.uses.length, ...drawn };
  run.uses.push(use);
  return use;
}

/** The hook is asked about the call at a step, and answers what `agy` is to run. No shell runs it yet. */
async function announceCall(
  run: Run,
  op: { readonly call: Call; readonly step: Step; readonly isStubborn?: boolean },
): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined) {
    skipped(run, "no connection is open");
    return;
  }
  const callId = CALL_IDS[op.call];
  let command = SERVE;
  let counted: string | undefined;
  if (op.isStubborn === true) {
    counted = `${run.stage.root}/terms.${run.shells.length}`;
    command = countingCommand(counted);
  }
  const before = newestUse(run, connection, callId);
  const use = askedUse(run, connection, callId);
  run.attributing = use;
  let maybe: Use | undefined;
  if (use !== before && before?.leftAt === op.step) {
    maybe = before;
  }
  const call = { ...commandCall(callId, command, CONVERSATION), stepIdx: op.step };
  const { dir } = connection.witness;
  const recorded = await namesIn(`${dir}/launches`);
  try {
    const line = await commandAllowedBySession(connection.witness, call);
    const token = await recordedSince(dir, recorded);
    run.announced = { connection, callId, step: op.step, line, token, counted, use, maybe };
  } catch (error: unknown) {
    skipped(run, `the hook failed (${String(error)})`);
  }
}

/** A real shell runs what the hook answered last. */
async function launchAnnounced(run: Run): Promise<void> {
  const { announced } = run;
  if (announced === undefined) {
    skipped(run, "the hook answered nothing to run");
    return;
  }
  run.announced = undefined;
  const { line, ...asked } = announced;
  let child: Launched;
  try {
    child = startedUnder(asked.connection.witness, run.stage.started, { command: line });
    await waitReady(child);
  } catch (error: unknown) {
    skipped(run, `the shell failed (${String(error)})`);
    return;
  }
  const seen = { terms: 0, judged: 0, isAwaited: false, isEndedByRun: false, isAccounted: false };
  run.shells.push({ n: run.shells.length, ...asked, child, ...seen });
}

/** The hook is asked about the call, and a real shell runs what it answers. */
async function witnessLaunch(run: Run, op: Extract<ModelOp, { kind: "witness" }>): Promise<void> {
  await announceCall(run, op);
  await launchAnnounced(run);
}

export { announceCall, launchAnnounced, witnessLaunch };
