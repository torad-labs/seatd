import { groupOf, isGroupAlive, ownGroup } from "./_acp-job-probe.adapter.ts";
import { rowsOf } from "./_acp-stop-frames.ts";
import { jobFile } from "./_acp-stop-jobs.ts";
import {
  agyState,
  emit,
  type Job,
  type JobSpec,
  rowEnded,
  type Session,
  type Started,
} from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "./acp-json.policy.ts";

/*
 * The commands of a product test's session (`_acp-stop-scene.ts`), each taken the way `agy` takes one: its hooks
 * are asked, the session is told the call began, the shell is started, and the call is answered as a task left
 * running, for which Desktop is shown a row. What `agy` later says of a task it writes in its transcript. Whether
 * a job runs, was signalled or has gone is read from the operating system and from the job's own files
 * (`_acp-stop-jobs.ts`).
 */

const FINISHED_OK = "Command exited with code 0.";

function jobOf(session: Session, spec: JobSpec): Job {
  const step = spec.step ?? session.nextCallStep;
  session.nextCallStep = Math.max(session.nextCallStep, step) + 1;
  const job: Job = {
    name: spec.name,
    callId: spec.callId ?? `call-${spec.name}`,
    step,
    command: spec.command,
    taskId: `${session.conversationId}/task-${step}`,
    pid: 0,
    pgid: 0,
  };
  session.jobs.push(job);
  return job;
}

async function askHooks(
  session: Session,
  call: { readonly job: Job; readonly toolName: string },
): Promise<JsonRecord> {
  const { job } = call;
  const agy = await session.world.agy();
  const toolCall = { id: job.callId, name: call.toolName, args: wireObject([["CommandLine", job.command]]) };
  return await agy.cue({ cue: "hook", call: { stepIdx: job.step, toolCall } });
}

/** `agy` asks its hooks about the command, as it does before it runs one; the hook's verdict. */
async function announce(session: Session, job: Job): Promise<JsonRecord> {
  return await askHooks(session, { job, toolName: "run_command" });
}

/** `agy` asks its hooks about a schedule of its own making; the hook's verdict. */
async function announceSchedule(session: Session, job: Job): Promise<JsonRecord> {
  return await askHooks(session, { job, toolName: "schedule" });
}

/** `agy` tells the session it began the call, without waiting for what Desktop is shown of it. */
async function tellCallBegun(session: Session, job: Job): Promise<void> {
  await emit(session, {
    sessionUpdate: "tool_call",
    toolCallId: job.callId,
    name: "run_command",
    title: job.command,
    kind: "execute",
    status: "in_progress",
    rawInput: wireObject([["CommandLine", job.command]]),
  });
}

/** `agy` tells the session it began the call; Desktop is shown a row for it. */
async function callBegun(session: Session, job: Job): Promise<void> {
  const before = rowsOf(session.world.frames, job.callId).length;
  await tellCallBegun(session, job);
  await session.world.until({
    what: `a row for ${job.callId}`,
    settled: () => rowsOf(session.world.frames, job.callId).length > before,
  });
}

/** `agy` starts the call's shell; the job is the test's own from the moment it is known. */
async function launch(
  session: Session,
  job: Job,
  how: { readonly isUnmarked?: boolean } = {},
): Promise<void> {
  const agy = await session.world.agy();
  const started = await agy.cue({ cue: "launch", callId: job.callId, isUnmarked: how.isUnmarked === true });
  const { pid } = started;
  if (typeof pid !== "number") {
    throw new Error(`agy started nothing for ${job.name}`);
  }
  job.pid = pid;
  job.pgid = pid;
  session.ends.push(ownGroup(pid, session.world.root));
  await session.world.until({
    what: `${job.name} running`,
    settled: () => Bun.file(jobFile(session.world, { pid, kind: "ready" })).exists(),
  });
  const group = groupOf(pid);
  if (group !== undefined && group !== pid) {
    throw new Error(`${job.name} does not lead its own group (pid ${job.pid}, group ${group})`);
  }
}

/** `agy`'s words for a call it left running as a task. */
function backgroundText(job: Job): string {
  return `Tool is running as a background task with task id: ${job.taskId}\nTask Description: ${job.command}`;
}

/** `agy` answers the call as a task it left running, without waiting for what Desktop is shown of it. */
async function tellLeftRunning(session: Session, job: Job): Promise<void> {
  const text = backgroundText(job);
  await emit(session, {
    sessionUpdate: "tool_call_update",
    toolCallId: job.callId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

/** `agy` answers the call as a task it left running; Desktop's row for that task. */
async function leftRunning(session: Session, job: Job): Promise<string> {
  await tellLeftRunning(session, job);
  await session.world.until({
    what: `a row for ${job.taskId}`,
    settled: () => rowsOf(session.world.frames, job.taskId).length > 0,
  });
  return rowsOf(session.world.frames, job.taskId).at(-1) ?? "";
}

/** One command from `agy`'s hook to Desktop's row for its task, in the order `agy` does it. */
async function startJob(session: Session, spec: JobSpec): Promise<Started> {
  const job = jobOf(session, spec);
  const verdict = await announce(session, job);
  if (verdict.decision !== "allow") {
    throw new Error(`the hook did not allow ${job.name}: ${JSON.stringify(verdict)}`);
  }
  await callBegun(session, job);
  await launch(session, job);
  return { job, row: await leftRunning(session, job) };
}

/**
 * `agy` writes in its transcript that it left the call running as a task, as it does whether or not it also says so
 * over ACP. The session reads the transcript from its first turn's end on.
 */
async function reportRunning(session: Session, job: Job): Promise<void> {
  session.nextReportStep += 1;
  const agy = await session.world.agy();
  const record = wireObject([
    ["step_index", session.nextReportStep],
    ["type", "GENERIC"],
    ["source", "MODEL"],
    ["status", "RUNNING"],
    ["content", backgroundText(job)],
  ]);
  await agy.cue({ cue: "transcript", record });
}

/** `agy` writes word from a task in its transcript, numbered after every step before it. */
async function report(
  session: Session,
  word: { readonly job: Job; readonly content: string },
): Promise<void> {
  session.nextReportStep += 1;
  const agy = await session.world.agy();
  const record = wireObject([
    ["step_index", session.nextReportStep],
    ["type", "SYSTEM_MESSAGE"],
    ["content", `[Message] sender=${word.job.taskId} content=${word.content}`],
  ]);
  await agy.cue({ cue: "transcript", record });
}

/** `agy` writes that the job's task finished, as it does when a command it left running exits. */
async function reportFinished(
  session: Session,
  job: Job,
  how: { readonly result?: string } = {},
): Promise<void> {
  const content = `Task id "${job.taskId}" finished with result:\n${how.result ?? FINISHED_OK}`;
  await report(session, { job, content });
}

function isRunning(job: Job): boolean {
  return isGroupAlive(job.pgid);
}

/** Waits for the operating system to list nobody in the job's group. */
async function gone(session: Session, job: Job): Promise<void> {
  await session.world.until({ what: `${job.name}'s group gone`, settled: () => !isRunning(job) });
}

/** Waits for the job to write again: it runs, by its own evidence, after this was asked. */
async function beatsAgain(session: Session, job: Job): Promise<void> {
  const beat = jobFile(session.world, { pid: job.pid, kind: "beat" });
  const before = Bun.file(beat).size;
  await session.world.until({
    what: `${job.name} still writing`,
    settled: () => Bun.file(beat).size > before,
  });
}

/** Waits for the Stop to have reached this very job: it noted its signal, or its group was ended outright. */
async function tookSignal(session: Session, job: Job): Promise<void> {
  const noted = jobFile(session.world, { pid: job.pid, kind: "term" });
  await session.world.until({
    what: `${job.name} taking its signal`,
    settled: async () => (await Bun.file(noted).exists()) || !isRunning(job),
  });
}

/** Waits for `agy` to have reaped the shell it started for the job: the group's leader is gone for good. */
async function shellReaped(session: Session, job: Job): Promise<void> {
  await session.world.until({
    what: `${job.name}'s shell reaped`,
    settled: async () =>
      arrayField(await agyState(session), "jobs")
        .filter(isJsonRecord)
        .some((started) => started.pid === job.pid && isJsonRecord(started.exit)),
  });
}

/** Lets a job that waits for its release go on to its end. */
async function letGo(session: Session, job: Job): Promise<void> {
  await Bun.write(jobFile(session.world, { pid: job.pid, kind: "release" }), "");
}

/** The job ends by itself and `agy` says so, as it does for a command it left running; Desktop is told the end. */
async function endsByItself(
  session: Session,
  started: Started,
  how: { readonly result?: string } = {},
): Promise<void> {
  await letGo(session, started.job);
  await gone(session, started.job);
  await reportFinished(session, started.job, how);
  await rowEnded(session, started.row);
}

export {
  announce,
  announceSchedule,
  beatsAgain,
  callBegun,
  endsByItself,
  gone,
  isRunning,
  jobOf,
  launch,
  leftRunning,
  letGo,
  report,
  reportFinished,
  reportRunning,
  shellReaped,
  startJob,
  tellCallBegun,
  tellLeftRunning,
  tookSignal,
};
