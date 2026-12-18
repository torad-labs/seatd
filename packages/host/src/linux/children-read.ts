import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Read } from "../process-facts.port.ts";
import { codeOf, failedRead, POSITIVE_ID, type ProcRoot, unreadable } from "./proc-root.ts";

/*
 * A Linux process's direct children, from every thread's own list under /proc/<pid>/task (proc(5)): threads keep
 * separate children lists, so the answer is their union. A thread that ends gives its children to another thread of
 * the process (find_new_reaper() in kernel/exit.c), before its stat line shows `Z` or `X`
 * (forget_original_parent() precedes exit_state in exit_notify()): a survivor read later lists them.
 *
 * A listing of task/ is no snapshot (open-files.ts names how proc_task_readdir() breaks), so a pass proves it named
 * every thread by task/'s link count, which proc_task_getattr() sets to the thread count plus two. Each pass reads
 * every thread's state, then every live thread's children, then counts the threads and reads their states again. A
 * thread that was ended before the pass is skipped: its children moved before that state, so a live thread read in
 * this pass lists them. A thread that was alive when the pass began and ended during it may have moved its children
 * to a thread already read, so the whole pass is read again. A thread that starts or ends during the pass changes the
 * count or a state, and is read again too.
 *
 * So a completed pass names every thread alive at its count, read all of them whole while they were alive, and saw
 * none of them end or move meanwhile: every direct child of the process alive throughout the read is in the answer.
 * The exceptions are three. The kernel's own `children` sequence may skip when children exit during its read
 * (fs/proc/array.c); a thread id can be reused inside the read; and in exit_notify() under tasklist_lock's write lock,
 * between forget_original_parent() and `tsk->exit_state = ...`, `__state` is still TASK_RUNNING, so a
 * `/proc/task/<tid>/stat` read can show `R` for a thread whose children have already moved — no userspace read can
 * close that nanosecond-scale window, which a pass could be accepted inside. A process reaped has no task/ (ENOENT,
 * absent); one exited and unreaped still lists its first thread, ended, and holds no child of its own. Past MAX_PASSES
 * listings the read is unreadable, never a short list.
 */

const MAX_PASSES = 8;
/** task/'s links besides one for each thread: proc_task_getattr() in fs/proc/base.c adds the threads to two. */
const TASK_FOLDER_LINKS = 2;
/** The states of a stat line that has ended (proc(5)): `Z`, `X` and `x`. */
const ENDED_STATES: ReadonlySet<string> = new Set(["Z", "X", "x"]);
const WHITESPACE = /\s+/u;
/** After its command's `) ` in a stat line, the state is the next character. */
const STATE_OFFSET = 2;

type ThreadState = "alive" | "ended" | "gone";
type PassRead = readonly number[] | "moved";

/** The pids a `children` file lists; anything else in it is no list this reader trusts. */
function processIds(contents: string): number[] {
  const trimmed = contents.trim();
  if (trimmed === "") {
    return [];
  }
  const ids = trimmed.split(WHITESPACE);
  if (ids.some((id) => !(POSITIVE_ID.test(id) && Number.isSafeInteger(Number(id))))) {
    throw new Error("process ids are unreadable");
  }
  return ids.map(Number);
}

/** One thread's state from its stat line; `gone` for a thread that ended and has left task/. */
function stateOf(task: string): ThreadState {
  try {
    const line = readFileSync(`${task}/stat`, "utf8");
    const close = line.lastIndexOf(") ");
    if (close < 0) {
      throw new Error("its stat line names no state");
    }
    const state = line.charAt(close + STATE_OFFSET);
    if (state === "") {
      throw new Error("its stat line names no state");
    }
    if (ENDED_STATES.has(state)) {
      return "ended";
    }
    return "alive";
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ESRCH") {
      return "gone";
    }
    throw error;
  }
}

/** One thread's children list, or `moved` for a thread that ended and left task/ while it was read. */
function childrenOfTask(task: string): number[] | "moved" {
  try {
    return processIds(readFileSync(`${task}/children`, "utf8"));
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ESRCH") {
      return "moved";
    }
    throw error;
  }
}

/** Every listed thread's state before any children list is read; `moved` when one left task/ meanwhile. */
function baselineStates(
  tasks: string,
  listed: readonly string[],
): ReadonlyMap<string, ThreadState> | "moved" {
  const states = new Map<string, ThreadState>();
  for (const task of listed) {
    const state = stateOf(`${tasks}/${task}`);
    if (state === "gone") {
      return "moved";
    }
    states.set(task, state);
  }
  return states;
}

/** Every live thread's children, together; `moved` when a live thread ended while its list was read. */
function readChildren(
  tasks: string,
  listed: readonly string[],
  baseline: ReadonlyMap<string, ThreadState>,
): Set<number> | "moved" {
  const children = new Set<number>();
  for (const task of listed) {
    if (baseline.get(task) === "alive") {
      const read = childrenOfTask(`${tasks}/${task}`);
      if (read === "moved") {
        return "moved";
      }
      for (const child of read) {
        children.add(child);
      }
    }
  }
  return children;
}

/**
 * Whether `listed` names every thread alive at its count and each still has the state it had when the pass began:
 * as many distinct threads as task/'s link count now says, none gone, and no live thread that ended meanwhile.
 */
function namesEveryThread(
  tasks: string,
  listed: readonly string[],
  baseline: ReadonlyMap<string, ThreadState>,
): boolean {
  const named = new Set(listed);
  const counted = statSync(tasks).nlink - TASK_FOLDER_LINKS;
  if (named.size !== counted) {
    return false;
  }
  for (const task of named) {
    if (stateOf(`${tasks}/${task}`) !== baseline.get(task)) {
      return false;
    }
  }
  return true;
}

/** One completed read of the process's children, or `moved` when its threads or lists changed during the pass. */
function readPass(tasks: string): PassRead {
  const listed = readdirSync(tasks);
  const baseline = baselineStates(tasks, listed);
  if (baseline === "moved") {
    return "moved";
  }
  const children = readChildren(tasks, listed, baseline);
  if (children === "moved") {
    return "moved";
  }
  if (!namesEveryThread(tasks, listed, baseline)) {
    return "moved";
  }
  return [...children].sort((left, right) => left - right);
}

/** One read of the process's children, retried until a pass holds still, bounded at MAX_PASSES listings. */
function readChildrenOf(tasks: string): readonly number[] | "unsettled" {
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const read = readPass(tasks);
    if (read !== "moved") {
      return read;
    }
  }
  return "unsettled";
}

/**
 * The direct children of `pid`: each thread's own list (proc(5), task/<tid>/children), together and sorted. A
 * process that ended throws ENOENT from its task folder, for the caller to read as absent.
 */
function childrenOf(proc: ProcRoot, pid: number): Read<readonly number[]> {
  const tasks = `${proc.root}/${pid}/task`;
  try {
    const read = readChildrenOf(tasks);
    if (read === "unsettled") {
      return unreadable(
        `${tasks} cannot be read: its threads or their children lists did not hold still for ${MAX_PASSES} listings`,
      );
    }
    return { kind: "known", value: read };
  } catch (error) {
    if (codeOf(error) !== undefined) {
      return failedRead(error, { proc, path: tasks });
    }
    return unreadable(`${tasks} cannot be read: ${String(error)}`);
  }
}

export { childrenOf };
