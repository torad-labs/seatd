import { askHooks } from "./_acp-fake-agy-hooks.ts";
import { type JsonObject, objectOf, textOf } from "./_acp-fake-agy-json.ts";
import { answered, begin, end, record, recordNext, takeStep, takeWord } from "./_acp-fake-agy-turns.ts";
import {
  complain,
  isGroupThere,
  killGroup,
  type StartedJob,
  type World,
} from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The calls and commands of the stand-in `agy` (`_acp-fake-agy.adapter.ts`). It asks its hooks before each call, and
 * starts the command line they answered with through the shell its PATH finds, leading a group of its own, in the
 * conversation's name; and it reaps it. How a command it left running ended it says once, in a message. Interrupted, it
 * kills every command it runs, as `agy` was seen to do; it signals none otherwise.
 */

const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
/** How often it looks whether a command it left running has ended. */
const LOOK_MS = 20;

/** The model makes a call: `agy` says so, asks its hooks, and keeps the command line they let run. */
async function makeCall(
  world: World,
  call: { readonly id: string; readonly name: string; readonly args: JsonObject; readonly step?: number },
): Promise<JsonObject> {
  const { id, name, args } = call;
  recordNext(world, { source: "MODEL", type: "PLANNER_RESPONSE", toolCalls: [{ name, args }] });
  const step = takeStep(world, world.conversation, call.step);
  begin(world, step, name);
  const answer = await askHooks(world, "PreToolUse", {
    conversationId: world.conversation,
    stepIdx: step,
    toolCall: { id, name, args },
  });
  if (answer.decision === "deny") {
    const reason = textOf(answer, "reason") ?? "";
    record(world, step, {
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      content: `tool call denied by pre-tool hook: ${reason}`,
    });
    end(world, step, "ERROR");
    answered(world, step);
    return { decision: "deny", reason, step };
  }
  const original = textOf(args, "CommandLine") ?? "";
  const bound = textOf(objectOf(answer, "overwrite"), "CommandLine") ?? original;
  world.announced.set(id, { step, original, bound });
  return { decision: "allow", commandLine: bound, step };
}

/** Says how a command left running ended, once its shell is reaped and nothing of its group runs. */
async function tellEnd(world: World, job: StartedJob): Promise<void> {
  while (job.exit === undefined || isGroupThere(job.pid)) {
    await Bun.sleep(LOOK_MS);
  }
  end(world, job.step);
  const sender = `${world.conversation}/task-${job.step}`;
  const text = `Task id "${sender}" finished with result:\nCommand exited with code ${job.exit.code}.`;
  await takeWord(world, { sender, text });
}

/** The call at `step` came to something, or was left running in the background. */
function endCall(
  world: World,
  came: {
    readonly step: number;
    readonly status: string;
    readonly text: string;
    readonly exitCode?: number | undefined;
  },
): void {
  record(world, came.step, {
    source: "MODEL",
    type: "GENERIC",
    status: came.status,
    content: came.text,
    ...(came.exitCode !== undefined && { exitCode: came.exitCode }),
  });
  const job = world.jobs.find((started) => started.step === came.step);
  if (came.status !== "RUNNING") {
    end(world, came.step, came.status);
  } else if (job?.isLeft === false) {
    job.isLeft = true;
    tellEnd(world, job).catch((error: unknown): void => complain(`lost a command's end: ${String(error)}`));
  }
  answered(world, came.step);
}

/** Starts the command of a call it was let make, or the line as it was before the hooks, and reaps it. */
function startJob(
  world: World,
  cue: { readonly callId: string; readonly isUnmarked: boolean; readonly shell: string | undefined },
): JsonObject {
  const call = world.announced.get(cue.callId);
  const shellPath = Bun.which(cue.shell ?? "bash");
  if (call === undefined || shellPath === null) {
    return { error: `nothing to launch for ${cue.callId}` };
  }
  let commandLine = call.bound;
  if (cue.isUnmarked) {
    commandLine = call.original;
  }
  const child = Bun.spawn({
    cmd: [shellPath, "-c", commandLine],
    env: { ...Bun.env, [CONVERSATION_VARIABLE]: world.conversation },
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const job: StartedJob = {
    callId: cue.callId,
    step: call.step,
    pid: child.pid,
    commandLine,
    isLeft: false,
    exit: undefined,
  };
  world.jobs.push(job);
  child.exited.then(
    (code: number): void => {
      let signal: string | null = null;
      if (child.signalCode !== null) {
        signal = String(child.signalCode);
      }
      job.exit = { code, signal };
    },
    (error: unknown): void => complain(`lost a command: ${String(error)}`),
  );
  return { pid: child.pid };
}

/** Kills the commands whose shells still run, each with its group. */
function killJobs(world: World): void {
  for (const job of world.jobs) {
    if (job.exit === undefined) {
      killGroup(job.pid);
    }
  }
}

export { endCall, killJobs, makeCall, startJob };
