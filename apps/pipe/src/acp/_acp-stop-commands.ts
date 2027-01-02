import { groupOf, isGroupAlive, ownGroup } from "./_acp-job-probe.adapter.ts";
import { rowsOf } from "./_acp-stop-frames.ts";
import { jobFile } from "./_acp-stop-jobs.ts";
import { agyState, type Job, type JobSpec, rowEnded, type Session, type Started } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The commands of a product test's session (`_acp-stop-scene.ts`), each taken the way `agy` takes one: the call is
 * made and its hooks asked, which shows Desktop a row for it, the shell is started, and the call comes to a task left
 * running, which has a row of its own. What `agy` later says of a task it writes in its transcript. Whether
 * a job runs, was signalled or has gone is read from the operating system and from the job's own files
 * (`_acp-stop-jobs.ts`).
 */

const FINISHED_OK = "Command exited with code 0.";

/** A command `agy` is to run; its step is known once the call is made (`announce`). */
function jobOf(session: Session, spec: JobSpec): Job {
  const { name, command, callId = `call-${name}`, step = 0 } = spec;
  const job: Job = { name, callId, shownCall: callId, command, step, taskId: "", pid: 0, pgid: 0 };
  session.jobs.push(job);
  return job;
}

/** `agy` makes a call of the job, at a step the test gives or its next; what its hooks answered. */
async function madeCall(
  session: Session,
  call: { readonly job: Job; readonly toolName: string; readonly step?: number | undefined },
): Promise<JsonRecord> {
  const { job, toolName, step } = call;
  const agy = await session.world.agy();
  const args = wireObject([["CommandLine", job.command]]);
  const made = await agy.cue({ cue: "call", callId: job.callId, name: toolName, args, step });
  job.step = Number(made.step);
  job.taskId = `${session.conversationId}/task-${job.step}`;
  return made;
}

/** `agy` calls for the command and the person lets it run; Desktop is shown a row for the call. */
async function announce(session: Session, job: Job, step?: number): Promise<void> {
  // A call id used again is shown under another name, so the row is known by its coming.
  const started = (): readonly JsonRecord[] =>
    session.world.frames.filter((frame) => frame.subtype === "task_started");
  const rows = (): number => started().length;
  const before = rows();
  const verdict = await madeCall(session, { job, toolName: "run_command", step });
  if (verdict.decision !== "allow") {
    throw new Error(`the hook did not allow ${job.name}: ${JSON.stringify(verdict)}`);
  }
  await session.world.until({
    what: `a row for ${job.callId}`,
    settled: () => rows() > before,
  });
  job.shownCall = stringField(started().at(before), "tool_use_id") ?? job.callId;
}

/** `agy` calls its own schedule tool; the hook's verdict. */
async function announceSchedule(session: Session, job: Job): Promise<JsonRecord> {
  return await madeCall(session, { job, toolName: "schedule" });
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

/** The call comes to a task `agy` leaves running, without waiting for what Desktop is shown of it. */
async function tellLeftRunning(session: Session, job: Job): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "result", step: job.step, status: "RUNNING", text: backgroundText(job) });
}

/** The call comes to a task `agy` leaves running; Desktop's row for that task. */
async function leftRunning(session: Session, job: Job): Promise<string> {
  await tellLeftRunning(session, job);
  await session.world.until({
    what: `a row for ${job.taskId}`,
    settled: () => rowsOf(session.world.frames, job.taskId).length > 0,
  });
  return rowsOf(session.world.frames, job.taskId).at(-1) ?? "";
}

/** One command from `agy`'s call to Desktop's row for its task. */
async function startJob(session: Session, spec: JobSpec): Promise<Started> {
  const job = jobOf(session, spec);
  await announce(session, job, spec.step);
  await launch(session, job);
  return { job, row: await leftRunning(session, job) };
}

/** `agy` has word from a task that goes on. */
async function report(session: Session, word: { readonly job: Job; readonly text: string }): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "word", sender: word.job.taskId, text: word.text });
}

/** `agy` says once more that the job's task finished, which it has said when the command ended. */
async function reportFinishedAgain(session: Session, job: Job): Promise<void> {
  await report(session, { job, text: `Task id "${job.taskId}" finished with result:\n${FINISHED_OK}` });
}

/**
 * `agy` sees that the command of a call it still waits for has ended with `exitCode`: the step is done, with the
 * code beside it and in its text, as `agy` records a command that failed.
 */
async function reportFailed(session: Session, job: Job, exitCode: number): Promise<void> {
  const agy = await session.world.agy();
  const text = `Command exited with code ${exitCode}.`;
  await agy.cue({ cue: "result", step: job.step, status: "DONE", text, exitCode });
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
async function endsByItself(session: Session, started: Started): Promise<void> {
  await letGo(session, started.job);
  await gone(session, started.job);
  await rowEnded(session, started.row);
}

export {
  announce,
  announceSchedule,
  beatsAgain,
  endsByItself,
  gone,
  isRunning,
  jobOf,
  launch,
  leftRunning,
  letGo,
  report,
  reportFailed,
  reportFinishedAgain,
  shellReaped,
  startJob,
  tellLeftRunning,
  tookSignal,
};
