import { hostProcesses } from "../composition/platform.ts";
import { isRunning } from "./_acp-launch-witness-scene.ts";
import { runningFile } from "./_acp-owned-processes.ts";
import { evidenceIn } from "./_acp-ownership-evidence.ts";
import type { DeskState, Run, Shell } from "./_acp-ownership-run.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * What a run of the ownership model waits for (`_acp-ownership-model.ts`), each a thing that happens and never a
 * count of milliseconds: what a scene needs of the session, for as long as it can still come, and the work of a
 * signal that may have been sent, by the system's own word. A command the system says is gone is waited for until
 * the test has its exit; one the system still holds a signal for, until the signal has done its work. A command
 * nothing was sent to is not waited for: it runs on. What the session may still be writing when an operation's own
 * wait has ended is waited for by `quiet`.
 */

/** How long between two looks at what is waited for. No wait counts them. */
const POLL_MS = 2;
/** The waits that have not ended, each with what it is for. */
const WAITING = new Map<symbol, string>();
/** The signal a Stop sends and the one that ends a command at once, as the system numbers them in a status. */
const SIGTERM_NUMBER = 15;
const SIGKILL_NUMBER = 9;
const ENDING_SIGNALS: readonly number[] = [SIGTERM_NUMBER, SIGKILL_NUMBER];
/** A process's status says it has ended and waits to be reaped. */
const REAPABLE = /^State:\s*Z/mu;
/** The signals a process's status says were sent to it and not taken yet, as a mask in hex. */
const PENDING = /^(?:SigPnd|ShdPnd):\s*(?<mask>[0-9a-f]+)/gmu;

/**
 * Whether a process's status says it is ending: it has ended and waits to be reaped, or one of those two signals was
 * sent to it and it has not taken it yet. Any other signal waiting there says nothing of a stop: a shell keeps the
 * news of a child's end waiting for as long as it waits for another.
 */
function isEndingBy(status: string): boolean {
  if (REAPABLE.test(status)) {
    return true;
  }
  for (const pending of status.matchAll(PENDING)) {
    // A mask's lowest bit is signal 1's.
    const waiting = BigInt(`0x${pending.groups?.mask ?? "0"}`);
    if (ENDING_SIGNALS.some((signal) => (waiting / 2n ** BigInt(signal - 1)) % 2n === 1n)) {
      return true;
    }
  }
  return false;
}

/** What a scene waits for, and what tells that it can no longer come. */
interface Awaited {
  /** What is waited for, in words for whoever reads a run that never ended. */
  readonly what: string;
  has(): boolean | Promise<boolean>;
  cannot?(): boolean | Promise<boolean>;
}

/**
 * Waits for what a scene needs for as long as it can still come, and says whether it came. There is no count of
 * polls or of milliseconds in it: how long a process takes on a loaded machine is not what the oracle measures. It
 * ends without it only when it can no longer come: the stage has closed, or `cannot` says so.
 */
async function awaited(run: Run, wait: Awaited): Promise<boolean> {
  const mine = Symbol(wait.what);
  const file = runningFile();
  WAITING.set(mine, `${wait.what} (operation ${run.step})`);
  try {
    for (;;) {
      if (runningFile() !== file) {
        throw new Error(`the test ended while it waited for ${wait.what} (started in ${file})`);
      }
      const isOver = run.stage.isOver() || (await wait.cannot?.()) === true;
      if (await wait.has()) {
        return true;
      }
      if (isOver) {
        return false;
      }
      await Bun.sleep(POLL_MS);
    }
  } finally {
    WAITING.delete(mine);
  }
}

/** Says what the oracle was still waiting for when its file ended: of a run the runner gave up on, where it hung. */
async function sayWaits(): Promise<void> {
  if (WAITING.size > 0) {
    await Bun.write(Bun.stderr, `the oracle was still waiting for: ${[...WAITING.values()].join("; ")}\n`);
  }
}

/** How many of the session's turns have ended: each ends with a result. */
function turnsOver(desk: DeskState): number {
  return desk.desk.emitted.filter((line) => line.type === "result").length;
}

/**
 * Whether the host reads a process of the group that runs, as a stop does before it signals a group
 * (`ProcessSignals.signalGroup`): the leader first, then the group's members, whoever they run as. A table read in
 * part, or none at all, may have left one out, so it is read as one that runs.
 */
function hasLiveMember(pgid: number): boolean {
  const facts = hostProcesses();
  if (facts === undefined) {
    return true;
  }
  const leader = facts.fact(pgid);
  if (leader.kind === "known" && leader.value.group === pgid) {
    return true;
  }
  const members = facts.inGroup(pgid);
  return members.kind !== "known" || members.value.length > 0;
}

/**
 * Whether no process of the command's group runs any more. Signal 0 finds no such group, or is refused for it: every
 * process of a command is the test's own, so a refusal is the system's for a group whose processes have all exited
 * (macOS refuses those). A group it takes the signal for may also be one of exited processes alone (Linux takes it
 * for those), so then the host's read of the processes that run says.
 */
function isGone(run: Run, shell: Shell): boolean {
  const pgid = shell.child.pid;
  try {
    run.host.kill(-pgid, 0);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH" || code === "EPERM") {
      return true;
    }
    throw error;
  }
  return !hasLiveMember(pgid);
}

/**
 * Whether the system says the process is ending: ended and not reaped yet, or with a signal it has not taken. False
 * where the system keeps no such word.
 */
async function isEnding(pid: number): Promise<boolean> {
  try {
    return isEndingBy(await Bun.file(`/proc/${pid}/status`).text());
  } catch (error: unknown) {
    // The process is gone, or this system keeps no such file: either way no signal waits there.
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) {
      return false;
    }
    throw error;
  }
}

/** Whether the process has ended, by the system's own word: there is none, or it has ended and waits to be reaped. */
async function hasEnded(run: Run, pid: number): Promise<boolean> {
  try {
    run.host.kill(pid, 0);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return true;
    }
    throw error;
  }
  return await isEnding(pid);
}

/** The children of a process, by the system's own word; none where it keeps no such word. */
async function childrenOf(pid: number): Promise<readonly number[] | undefined> {
  try {
    const listed = await Bun.file(`/proc/${pid}/task/${pid}/children`).text();
    return listed
      .split(" ")
      .filter((child) => child.trim().length > 0)
      .map(Number);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether a command that runs on through the stop signal is still taking one. Such a command waits on a child that
 * the signal ends with it, notes the signal and only then starts the next: while it has no child, or one that is
 * ending, a signal it was sent is not yet in its count.
 */
async function isTaking(shell: Shell): Promise<boolean> {
  if (shell.counted === undefined) {
    return false;
  }
  const children = await childrenOf(shell.child.pid);
  if (children === undefined) {
    return false;
  }
  for (const child of children) {
    if (await isEnding(child)) {
      return true;
    }
  }
  return children.length === 0;
}

/** How many stop signals the command has noted. */
async function countedBy(shell: Shell): Promise<number> {
  if (shell.counted === undefined) {
    return 0;
  }
  const noted = Bun.file(shell.counted);
  if (await noted.exists()) {
    return noted.size;
  }
  return 0;
}

/** Whether a signal sent to the command has work still to do, by the system's own word. */
async function isUnsettled(run: Run, shell: Shell): Promise<boolean> {
  return isGone(run, shell) || (await isEnding(shell.child.pid)) || (await isTaking(shell));
}

/**
 * Waits for the work of every signal sent to the run's commands so far, and for the test to have seen it: the exit
 * of a command that is gone, and the count of one that runs on.
 */
async function settled(run: Run): Promise<void> {
  for (const shell of run.shells) {
    while (isRunning(shell.child) && (await isUnsettled(run, shell))) {
      if (isGone(run, shell)) {
        await shell.child.exited;
      } else {
        await Bun.sleep(POLL_MS);
      }
    }
    shell.terms = await countedBy(shell);
  }
}

/**
 * What the oracle judges of a run as it lies now: what Desktop was told, which commands run, and each folder's
 * evidence files with the size and the time of their last change.
 */
function looked(run: Run): string {
  return JSON.stringify({
    told: run.desks.map((desk) => desk.desk.emitted.length),
    commands: run.shells.map((shell) => [isRunning(shell.child), shell.child.signalCode]),
    folders: run.connections.map((connection) =>
      evidenceIn(connection.witness.dir).map((file) => {
        const record = Bun.file(file.path);
        return [file.path, record.size, record.lastModified];
      }),
    ),
  });
}

/**
 * Waits until what the oracle judges has stopped changing: a look after a turn of the loop and a read through the
 * disk finds what the look before it did. What the session or a translator wrote meanwhile, as work that follows
 * from the operation without anything left to wait for, is then in the folders and in what Desktop was told. It
 * counts no time: a loaded machine only makes it take more looks.
 */
async function quiet(run: Run): Promise<void> {
  const disk = Bun.file(`${run.stage.root}/prompts`);
  let before = looked(run);
  for (;;) {
    await Bun.sleep(0);
    await disk.exists();
    const now = looked(run);
    if (now === before || run.stage.isOver()) {
      return;
    }
    before = now;
  }
}

export { awaited, hasEnded, isGone, quiet, sayWaits, settled, turnsOver };
