import { MAX_ENVIRONMENT_BYTES } from "../environment-variables.ts";
import {
  type OpenFiles,
  type ProcessCpu,
  type ProcessFact,
  type ProcessFacts,
  type ProcessIdentity,
  type ProcessUse,
  type Read,
  unreadable,
} from "../process-facts.port.ts";
import { identityIn, isExitedIn, isTranslatedIn, KINFO_PROC_BYTES, kinfoMib } from "./kinfo-proc.ts";
import { checkLayout } from "./layout-canary.ts";
import {
  type ListPidsRequest,
  machTimebase,
  procListPids,
  procPidInfo,
  procPidRusage,
  sysctlMib,
  type Timebase,
} from "./libsystem.ts";
import { descriptorBuffers, openFilesOf, openPathsOf } from "./open-files.ts";
import {
  factOf,
  PROC_PGRP_ONLY,
  PROC_PIDLISTTHREADS,
  PROC_PIDTASKALLINFO,
  PROC_PPID_ONLY,
  PROC_TTY_ONLY,
  PROC_UID_ONLY,
  processUseOf,
  RUSAGE_INFO_V4,
  RUSAGE_V4_BYTES,
  TASKALLINFO_BYTES,
  type TaskAllInfo,
} from "./proc-info.ts";
import { environmentIn } from "./process-args.ts";
import { failed } from "./read-failures.ts";
import { darwinStartAs } from "./start-forms.ts";
import { taskIn } from "./task-read.ts";
import { bytesOf, wholeList } from "./whole-list.ts";

/*
 * ProcessFacts on macOS, from libproc and sysctl through bun:ffi. Each read is one system call, or a few, into a
 * buffer the adapter owns: 40 to 50 seats are observed at once, so no process is ever spawned to answer (no ps, no
 * lsof). Reads are synchronous on one thread, so the buffers are reused safely.
 */

/** `{CTL_KERN, KERN_PROCARGS2}`, the MIB of a process's argument area, before its pid. */
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
/** macOS's ARG_MAX (kern.argmax): no argument area is larger. */
const MAX_ARGUMENT_AREA_BYTES = 1_048_576;
const PID_BYTES = 4;
const THREAD_HANDLE_BYTES = 8;
const FIRST_LISTED = 256;

/** What one adapter reads into, allocated once and grown when a list is longer. */
interface Buffers {
  readonly task: Uint8Array;
  readonly kinfo: Uint8Array;
  pids: Uint8Array;
  threads: Uint8Array;
  arguments: Uint8Array;
  readonly usage: Uint8Array;
}

/**
 * One `proc_taskallinfo` of `pid`, of a live process. A process whose exit has begun loses its task, and from then on,
 * a zombie too, its read fails with ESRCH and it is absent; one read in the moment before is absent by its mark
 * (`isEnded`). Its fact, its children and the lists of a terminal's and a user's live processes ask here first, so
 * they say the same of it at every moment of its exit, as its identity and its group's members do from `kinfo_proc`.
 * `threads`, `use`, the open files and paths, the environment and the layout check are read without it.
 */
function taskOf(pid: number, into: Uint8Array): Read<TaskAllInfo> {
  const read = procPidInfo({ pid, flavor: PROC_PIDTASKALLINFO }, into);
  if (!read.ok) {
    return failed("proc_pidinfo PROC_PIDTASKALLINFO", read.error);
  }
  return taskIn({ bytes: into, length: read.value });
}

/**
 * `pid`'s identity from its `kinfo_proc`, which sysctl gives for another user's process too, where `proc_pidinfo`
 * answers EPERM: what lets a walk up a process's parents pass a process of root, as every process of the user has one
 * above it (launchd, and login or sshd-session).
 */
function identityAt(pid: number, into: Uint8Array): Read<ProcessIdentity> {
  const read = sysctlMib(kinfoMib(pid), into);
  if (!read.ok) {
    return failed("sysctl KERN_PROC_PID", read.error);
  }
  return identityIn(pid, { bytes: into, length: read.value });
}

/** Whether `pid`'s `kinfo_proc` shows it exited and unreaped; a failed read proves nothing. */
function isExitedAt(pid: number, into: Uint8Array): boolean {
  const read = sysctlMib(kinfoMib(pid), into);
  return read.ok && isExitedIn(pid, { bytes: into, length: read.value });
}

/** Whether `pid`'s `kinfo_proc` shows Rosetta 2 runs it; a failed read proves nothing. */
function isTranslatedAt(pid: number, into: Uint8Array): boolean {
  const read = sysctlMib(kinfoMib(pid), into);
  return read.ok && isTranslatedIn(pid, { bytes: into, length: read.value });
}

/** `pid`'s threads: libproc's 64-bit handles, unique among its live threads, as sorted decimal ids. */
function threadsOf(pid: number, buffers: Buffers): Read<readonly string[]> {
  const list = wholeList({ current: buffers.threads, unit: THREAD_HANDLE_BYTES }, (buffer) =>
    bytesOf(procPidInfo({ pid, flavor: PROC_PIDLISTTHREADS }, buffer), "proc_pidinfo PROC_PIDLISTTHREADS"),
  );
  if (list.kind !== "known") {
    return list;
  }
  buffers.threads = list.value.into;
  const { into, bytes } = list.value;
  const handles = new BigUint64Array(into.buffer, into.byteOffset, bytes / THREAD_HANDLE_BYTES);
  return { kind: "known", value: Array.from(handles.toSorted(), String) };
}

/** The pids a `proc_listpids` list of this type names, sorted, the buffer grown until the list fits. */
function pidsListed(request: ListPidsRequest, buffers: Buffers): Read<readonly number[]> {
  const list = wholeList({ current: buffers.pids, unit: PID_BYTES }, (buffer) =>
    bytesOf(procListPids(request, buffer), `proc_listpids type ${request.type}`),
  );
  if (list.kind !== "known") {
    return list;
  }
  buffers.pids = list.value.into;
  const { into, bytes } = list.value;
  const pids = new Int32Array(into.buffer, into.byteOffset, bytes / PID_BYTES);
  return { kind: "known", value: [...pids].filter((pid) => pid > 0).toSorted((left, right) => left - right) };
}

/**
 * The listed pids that are live processes: the kernel's lists also name zombies and processes whose exit has begun,
 * which the contract calls absent (`taskOf`).
 */
function livePidsListed(request: ListPidsRequest, buffers: Buffers): Read<readonly number[]> {
  const pids = pidsListed(request, buffers);
  if (pids.kind !== "known") {
    return pids;
  }
  return { kind: "known", value: pids.value.filter((pid) => taskOf(pid, buffers.task).kind !== "absent") };
}

/**
 * Every live process in group `pgid`, of any user: the kernel's own filter of every process by its group, each then
 * read from its `kinfo_proc`, which another user's process gives too, so that a zombie the list names is left out,
 * and so is one whose exit has begun, which `fact` already finds absent.
 */
function groupMembersOf(pgid: number, buffers: Buffers): Read<readonly number[]> {
  const pids = pidsListed({ type: PROC_PGRP_ONLY, typeinfo: pgid }, buffers);
  if (pids.kind !== "known") {
    return pids;
  }
  const members: number[] = [];
  for (const pid of pids.value) {
    const identity = identityAt(pid, buffers.kinfo);
    if (identity.kind === "unreadable") {
      return identity;
    }
    if (identity.kind === "known") {
      members.push(pid);
    }
  }
  return { kind: "known", value: members };
}

/**
 * `pid`'s direct children, from the kernel's own filter of its process table. An empty list is also what a pid no
 * process has gets, so the parent is read after the list, and a parent that is gone is absent.
 */
function childrenOf(pid: number, buffers: Buffers): Read<readonly number[]> {
  const children = pidsListed({ type: PROC_PPID_ONLY, typeinfo: pid }, buffers);
  if (children.kind !== "known") {
    return children;
  }
  const parent = taskOf(pid, buffers.task);
  if (parent.kind !== "known") {
    return parent;
  }
  return children;
}

/** What `pid` uses now, from `proc_pid_rusage`: its footprint and its CPU time. */
function processUseAt(pid: number, buffers: Buffers, timebase: Timebase): Read<ProcessUse> {
  const read = procPidRusage({ pid, flavor: RUSAGE_INFO_V4 }, buffers.usage);
  if (!read.ok) {
    return failed("proc_pid_rusage", read.error);
  }
  return { kind: "known", value: processUseOf(buffers.usage, timebase) };
}

/** `pid`'s argument area, asked for its size first: a buffer shorter than the area loses its start. */
function argumentAreaOf(pid: number, buffers: Buffers): Read<Uint8Array> {
  const mib = [CTL_KERN, KERN_PROCARGS2, pid];
  const size = sysctlMib(mib);
  if (!size.ok) {
    return failed("sysctl KERN_PROCARGS2", size.error);
  }
  if (size.value > MAX_ARGUMENT_AREA_BYTES) {
    return unreadable(`its argument area is ${size.value} bytes, past macOS's ARG_MAX`);
  }
  if (buffers.arguments.byteLength < size.value) {
    buffers.arguments = new Uint8Array(size.value);
  }
  const read = sysctlMib(mib, buffers.arguments.subarray(0, size.value));
  if (!read.ok) {
    return failed("sysctl KERN_PROCARGS2", read.error);
  }
  return { kind: "known", value: buffers.arguments.subarray(0, read.value) };
}

/**
 * The named variables of `pid`'s environment. The kernel answers EINVAL both for a pid no process has and for one
 * whose area this user may not read, so a failure reads the process to tell the two apart.
 */
function environmentOf(
  request: { readonly pid: number; readonly names: readonly string[] },
  buffers: Buffers,
): Read<ReadonlyMap<string, string | undefined>> {
  const area = argumentAreaOf(request.pid, buffers);
  if (area.kind !== "known") {
    const process = taskOf(request.pid, buffers.task);
    if (process.kind !== "known") {
      return process;
    }
    return area;
  }
  const environment = environmentIn(area.value, request.names);
  if (environment.kind === "variables") {
    return { kind: "known", value: environment.variables };
  }
  if (environment.kind === "none") {
    return unreadable("no environment was returned: a restricted binary's, or one started with none");
  }
  if (environment.kind === "tooLong") {
    return unreadable(`its environment is longer than ${MAX_ENVIRONMENT_BYTES} bytes`);
  }
  return unreadable("its argument area is not the layout KERN_PROCARGS2 gives");
}

/** ProcessFacts on macOS. Opens libSystem, reads its own process once to check the layout, and throws if it is off. */
export function createDarwinProcessFacts(): ProcessFacts {
  const timebase = machTimebase();
  const buffers: Buffers = {
    task: new Uint8Array(TASKALLINFO_BYTES),
    kinfo: new Uint8Array(KINFO_PROC_BYTES),
    pids: new Uint8Array(FIRST_LISTED * PID_BYTES),
    threads: new Uint8Array(FIRST_LISTED * THREAD_HANDLE_BYTES),
    arguments: new Uint8Array(MAX_ENVIRONMENT_BYTES),
    usage: new Uint8Array(RUSAGE_V4_BYTES),
  };
  const files = descriptorBuffers();
  checkLayout({ task: buffers.task, kinfo: buffers.kinfo }, timebase);
  return {
    fact: (pid: number): Read<ProcessFact> => {
      const task = taskOf(pid, buffers.task);
      if (task.kind !== "known") {
        return task;
      }
      return factOf(task.value, timebase);
    },
    identity: (pid: number): Read<ProcessIdentity> => identityAt(pid, buffers.kinfo),
    isExitedUnreaped: (pid: number): boolean => isExitedAt(pid, buffers.kinfo),
    isTranslated: (pid: number): boolean => isTranslatedAt(pid, buffers.kinfo),
    threads: (pid: number): Read<readonly string[]> => threadsOf(pid, buffers),
    children: (pid: number): Read<readonly number[]> => childrenOf(pid, buffers),
    // macOS shows no unprivileged process the call or the file another waits on, so nothing is ever proven.
    hasTerminalInputWait: (): boolean => false,
    openFiles: (pid: number, limit: number): Read<OpenFiles> => openFilesOf({ pid, limit }, files),
    openPaths: (pid: number, limit: number): Read<readonly string[]> => openPathsOf({ pid, limit }, files),
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> =>
      environmentOf({ pid, names }, buffers),
    use: (pid: number): Read<ProcessUse> => processUseAt(pid, buffers, timebase),
    // One call answers both, so its CPU time costs what its use does.
    cpu: (pid: number): Read<ProcessCpu> => processUseAt(pid, buffers, timebase),
    onTerminal: (device: number): Read<readonly number[]> => {
      if (device === 0) {
        return { kind: "known", value: [] };
      }
      return livePidsListed({ type: PROC_TTY_ONLY, typeinfo: device }, buffers);
    },
    ofUser: (): Read<readonly number[]> => {
      const user = process.geteuid?.();
      if (user === undefined) {
        return unreadable("the runtime names no user this process runs as");
      }
      return livePidsListed({ type: PROC_UID_ONLY, typeinfo: user }, buffers);
    },
    inGroup: (pgid: number): Read<readonly number[]> => groupMembersOf(pgid, buffers),
    startAs: darwinStartAs,
  };
}
