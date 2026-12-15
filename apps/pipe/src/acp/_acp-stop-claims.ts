import { gone, isRunning } from "./_acp-stop-commands.ts";
import {
  endFramesOf,
  endsOf,
  isEndOf,
  isRowShown,
  isUnresolvedWord,
  isUnverified,
  listedRowsOf,
  replyTo,
  rowsOf,
  type StopReply,
  unmadeIn,
  unresolvedWordsOf,
} from "./_acp-stop-frames.ts";
import { jobFile } from "./_acp-stop-jobs.ts";
import { type Job, rowEnded, type Session, stop } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What a product test holds Desktop's frames to (`acp-stop-product*.integration.test.ts`), judged against what the
 * operating system said of each job as the frame was read (`_acp-stop-scene.ts` keeps the two together). Each
 * judgement names what is wrong in words, so a failing test reads as the fault it found; nothing wrong is the empty
 * list.
 */

const POLL_MS = 25;
/** What a job writes each time round its loop (`_acp-stop-jobs.ts`), and how many rounds settle a signal's note. */
const ROUND_BYTES = 2;
const SETTLING_ROUNDS = 2;

/** A command that outlived the connection it was started on. */
interface Carried {
  readonly job: Job;
  /** Desktop's row for it on the connection it was started on. */
  readonly row: string;
  /** Where the frames of the connection that took over begin. */
  readonly from: number;
  /** The session it was started in, when the launcher itself was replaced and this one's frames begin anew. */
  readonly before?: Session;
}

/** The ends Desktop has been told for the row, in order: a row is told its end exactly once. */
function toldOf(session: Session, row: string): readonly string[] {
  return endsOf(session.world.frames, row);
}

/** Whether the frame of `claim` says that `job` ended, or that its call was stopped, while its group lived. */
function isFalseEnd(session: Session, claim: Session["claims"][number], job: Job): boolean {
  // A frame that says the task's state is not known claims no end of it.
  if (!claim.alive.includes(job.pgid) || isUnresolvedWord(claim.frame)) {
    return false;
  }
  const { frames } = session.world;
  const isTaskEnd = rowsOf(frames, job.taskId).some((row) => isEndOf(claim.frame, row));
  const isCallStopped =
    rowsOf(frames, job.callId).some((row) => isEndOf(claim.frame, row)) && claim.frame.status === "stopped";
  return isTaskEnd || isCallStopped;
}

/** Every end Desktop was told of while the job it names still ran: none, when the product tells no end unseen. */
function falseEnds(session: Session): readonly string[] {
  const found: string[] = [];
  for (const claim of session.claims) {
    for (const job of session.jobs) {
      if (isFalseEnd(session, claim, job)) {
        found.push(`${job.name} read ${stringField(claim.frame, "status") ?? ""} while it ran`);
      }
    }
  }
  return found;
}

/** Whether the job's group lived when the answer to `requestId` was read. */
function ranAtReply(session: Session, answered: { readonly requestId: string; readonly job: Job }): boolean {
  const claim = session.claims.find(
    (candidate) => replyTo([candidate.frame], answered.requestId) !== undefined,
  );
  return claim?.alive.includes(answered.job.pgid) === true;
}

/** What is wrong in how Desktop shows a command that still runs: its row is listed, and was told no end. */
function runningRowFaults(
  session: Session,
  shown: { readonly job: Job; readonly row: string },
): readonly string[] {
  const faults: string[] = [];
  if (!isRunning(shown.job)) {
    return faults;
  }
  if (!listedRowsOf(session.world.frames).includes(shown.row)) {
    faults.push(`${shown.job.name} still runs and its row is not listed`);
  }
  const told = toldOf(session, shown.row);
  if (told.length > 0) {
    faults.push(`${shown.job.name} still runs and was told ${told.join(", ")}`);
  }
  return faults;
}

/**
 * Waits until the job has gone round its loop twice more, or has ended. A job notes a signal between two rounds, so
 * one sent before this was asked is noted by then. Asked of the job's own files and the operating system alone: it
 * holds whether or not the launcher still runs.
 */
async function roundsOn(session: Session, job: Job): Promise<void> {
  const beat = jobFile(session.world, { pid: job.pid, kind: "beat" });
  const wanted = Bun.file(beat).size + SETTLING_ROUNDS * ROUND_BYTES;
  while (isRunning(job) && Bun.file(beat).size < wanted) {
    await Bun.sleep(POLL_MS);
  }
}

/** The signals the job noted it was sent, by name and in order; nothing, when it noted none. */
async function signalsOf(session: Session, job: Job): Promise<string> {
  const noted = Bun.file(jobFile(session.world, { pid: job.pid, kind: "term" }));
  if (!(await noted.exists())) {
    return "";
  }
  return (await noted.text()).trim().split("\n").join(", ");
}

function notedWords(noted: string): string {
  if (noted === "") {
    return "it noted no signal";
  }
  return `it noted ${noted}`;
}

/**
 * What is wrong when nobody pressed Stop on the job: it was ended, or was sent a signal it noted. A command is
 * ended by the person's Stop of its own row and by nothing else the product does.
 */
async function unaskedFaults(session: Session, job: Job): Promise<readonly string[]> {
  await roundsOn(session, job);
  const noted = await signalsOf(session, job);
  if (!isRunning(job)) {
    return [`${job.name} was ended with no Stop pressed on it: ${notedWords(noted)}`];
  }
  if (noted !== "") {
    return [`${job.name} was sent ${noted} with no Stop pressed on it`];
  }
  return [];
}

/** A Stop pressed on a command whose shell has left while members of its group run on, and its answer. */
interface LeaderlessStop {
  readonly job: Job;
  readonly row: string;
  readonly requestId: string;
  readonly reply: StopReply;
}

/**
 * Names what is wrong in the answer to a Stop of a command whose shell has left while members of its group run on.
 * Either the Stop is made on those members, which end, and the row reads stopped; or it is refused because they
 * could not be verified, none was sent a signal, and the row stays as it was. Called stopped while a member lived,
 * or gone, it is a fault.
 */
async function leaderlessFaults(session: Session, pressed: LeaderlessStop): Promise<readonly string[]> {
  const { job, row, reply } = pressed;
  const isCalledStopped = reply.kind === "stopped" && ranAtReply(session, pressed);
  if (reply.kind === "gone" || isCalledStopped) {
    return [`${job.name}'s child still ran and its Stop was answered ${reply.kind}: ${unmadeIn(reply)}`];
  }
  if (reply.kind === "refused") {
    const faults = [...(await unaskedFaults(session, job)), ...runningRowFaults(session, { job, row })];
    if (!isUnverified(reply)) {
      faults.push(`${job.name}'s Stop was refused without saying it could not be verified: ${reply.said}`);
    }
    return faults;
  }
  await gone(session, job);
  await rowEnded(session, row);
  if (toldOf(session, row).join() !== "stopped") {
    return [`${job.name} was stopped and its row was told ${toldOf(session, row).join(", ")}`];
  }
  return [];
}

/** The ends that show the carried command as over, on either launcher, but for words that its state is not known. */
function shownOver(session: Session, carried: Carried, rows: readonly string[]): readonly string[] {
  const told: readonly JsonRecord[] = [
    ...endFramesOf(carried.before?.world.frames ?? [], rows),
    ...endFramesOf(session.world.frames, rows),
  ];
  return told.filter((frame) => !isUnresolvedWord(frame)).map((frame) => stringField(frame, "status") ?? "");
}

/** Desktop's row for the carried command on this launcher: the latest shown for its task, or its own shown again. */
function rowNow(session: Session, carried: Carried): string | undefined {
  const { frames } = session.world;
  const latest = rowsOf(frames, carried.job.taskId).at(-1);
  if (latest === undefined && isRowShown(frames, carried.row)) {
    return carried.row;
  }
  return latest;
}

/**
 * Presses Stop on the row a carried command still has. Either the Stop is made, the command ends and its row reads
 * stopped; or it is refused with the reason, and the command runs on unsignalled with its row still shown.
 */
async function pressCarried(
  session: Session,
  shown: { readonly job: Job; readonly row: string },
): Promise<readonly string[]> {
  const { job, row } = shown;
  const reply = await stop(session, row);
  if (reply.kind === "gone") {
    return [`${job.name} still runs and its Stop was answered: ${reply.said}`];
  }
  if (reply.kind === "refused") {
    return [...(await unaskedFaults(session, job)), ...runningRowFaults(session, shown)];
  }
  await gone(session, job);
  await rowEnded(session, row);
  if (toldOf(session, row).join() !== "stopped") {
    return [`${job.name} was stopped and its row was told ${toldOf(session, row).join(", ")}`];
  }
  return [];
}

/**
 * Names what is wrong in how a command that outlived its connection is accounted for. The change of connection
 * neither ends nor signals it, and it is not shown as done or stopped. Then one of two holds: Desktop has a row
 * for it whose Stop is made on it alone, or is refused with the reason while it runs on; or Desktop is told in
 * words, naming it, that its state is not known. It never vanishes with nothing said.
 */
async function accountCarried(session: Session, carried: Carried): Promise<readonly string[]> {
  const { job } = carried;
  const { frames } = session.world;
  const rows = [...new Set([carried.row, ...rowsOf(frames, job.taskId)])];
  const faults = [...(await unaskedFaults(session, job))];
  const shown = shownOver(session, carried, rows);
  if (shown.length > 0) {
    faults.push(`${job.name} still runs and was shown as ${shown.join(", ")}`);
  }
  if (faults.length > 0) {
    return faults;
  }
  const row = rowNow(session, carried);
  if (row !== undefined && toldOf(session, row).length === 0) {
    return await pressCarried(session, { job, row });
  }
  if (unresolvedWordsOf(frames, { from: carried.from, names: [job.taskId, ...rows] }).length === 0) {
    return [`${job.name} still runs, Desktop has no row for it and is told nothing of it`];
  }
  return [];
}

export { accountCarried, falseEnds, leaderlessFaults, ranAtReply, runningRowFaults, toldOf, unaskedFaults };
