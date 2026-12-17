import { readdirSync, readFileSync, statSync } from "node:fs";
import type {
  OpenFiles,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "../process-facts.port.ts";
import { MAX_ENVIRONMENT_BYTES, variablesAt } from "./environment.ts";
import { foreignTableOf } from "./foreign-table.ts";
import { openFilesOf, openPathsOf } from "./open-files.ts";
import { boundedRead, codeOf, failedRead, identityOf, type ProcRoot, unreadable } from "./proc-root.ts";
import { linuxStartsAs } from "./start-forms.ts";
import { factOf, ticksOf, USEC_PER_TICK } from "./stat-line.ts";
import { readSyscallsOf } from "./terminal-syscall.policy.ts";

/*
 * ProcessFacts on Linux, over /proc (proc(5)). Reads are synchronous, as a walk reads a process twice and compares,
 * and node:fs is the one way Bun reads a file synchronously (11-bun-native-policy.md).
 */

const BYTES_PER_KIB = 1024;
/** The proportional share of memory a process holds, in smaps_rollup (proc(5)). */
const PSS_ROW = /^Pss:\s+(?<kib>\d+) kB$/mu;
const WHITESPACE = /\s+/u;
const POSITIVE_ID = /^[1-9]\d*$/u;
/** Expected /proc read errors when a process exits mid-scan or is restricted by permissions. */
const IGNORABLE_PROC_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ESRCH",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ELOOP",
]);

function isIgnorableProcError(error: unknown): boolean {
  const code = codeOf(error);
  return code !== undefined && IGNORABLE_PROC_CODES.has(code);
}

/** The pids a `children` file lists, sorted; anything else in it is no list this reader trusts. */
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

/** One thread's children. A thread that ended is no proof its process did, so it throws as unreadable. */
function childrenOfTask(task: string): number[] {
  try {
    return processIds(readFileSync(`${task}/children`, "utf8"));
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      throw new Error("a thread ended while its children were read", { cause: error });
    }
    throw error;
  }
}

/** The direct children of `pid`: each thread's own list (proc(5), task/<tid>/children), together. */
function childrenOf(proc: ProcRoot, pid: number): Read<readonly number[]> {
  const path = `${proc.root}/${pid}/task`;
  let tasks: string[];
  try {
    tasks = readdirSync(path);
  } catch (error) {
    return failedRead(error, { proc, path });
  }
  try {
    const children = new Set(tasks.flatMap((task) => childrenOfTask(`${path}/${task}`)));
    return { kind: "known", value: [...children].sort((left, right) => left - right) };
  } catch (error) {
    return unreadable(`${path} cannot be read: ${String(error)}`);
  }
}

/**
 * Whether a sleeping process on a terminal is in a call that reads one descriptor (proc(5), syscall), and that
 * descriptor is its terminal. Anything unread or unknown is false, which proves nothing.
 */
function isReadingTerminal(proc: ProcRoot, fact: ProcessFact): boolean {
  if (fact.run !== "sleeping" || fact.terminal === 0) {
    return false;
  }
  try {
    const [call, descriptor] = readFileSync(`${proc.root}/${fact.pid}/syscall`, "utf8")
      .trim()
      .split(WHITESPACE);
    const fd = Number(descriptor);
    if (!(readSyscallsOf(process.arch).includes(Number(call)) && Number.isSafeInteger(fd)) || fd < 0) {
      return false;
    }
    const target = statSync(`${proc.root}/${fact.pid}/fd/${fd}`);
    return target.isCharacterDevice() && target.rdev === fact.terminal;
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/** A read of `pid`'s descriptors by `read`, which answers undefined past `limit`. */
function descriptorsAt<Value>(
  proc: ProcRoot,
  request: { readonly pid: number; readonly limit: number },
  read: (root: string, request: { readonly pid: number; readonly limit: number }) => Value | undefined,
): Read<Value> {
  const path = `${proc.root}/${request.pid}`;
  try {
    const value = read(proc.root, request);
    if (value === undefined) {
      return unreadable(`${request.pid} holds more than ${request.limit} descriptors`);
    }
    return { kind: "known", value };
  } catch (error) {
    if (codeOf(error) !== undefined) {
      return failedRead(error, { proc, path });
    }
    return unreadable(`${path} cannot be read: ${String(error)}`);
  }
}

function environmentAt(
  proc: ProcRoot,
  request: { readonly pid: number; readonly names: readonly string[] },
): Read<ReadonlyMap<string, string | undefined>> {
  const path = `${proc.root}/${request.pid}/environ`;
  try {
    const variables = variablesAt(path, request.names);
    if (variables === undefined) {
      return unreadable(`its environment is longer than ${MAX_ENVIRONMENT_BYTES} bytes`);
    }
    return { kind: "known", value: variables };
  } catch (error) {
    return failedRead(error, { proc, path });
  }
}

/** What `pid` uses: its CPU time from its stat line, its proportional share of memory from smaps_rollup. */
function useOf(proc: ProcRoot, pid: number): Read<ProcessUse> {
  const statPath = `${proc.root}/${pid}/stat`;
  const rollupPath = `${proc.root}/${pid}/smaps_rollup`;
  let line: string;
  let rollup: string;
  try {
    line = boundedRead(statPath);
    rollup = readFileSync(rollupPath, "utf8");
  } catch (error) {
    return failedRead(error, { proc, path: rollupPath });
  }
  const fact = factOf(pid, line);
  if (fact.kind !== "known") {
    return fact;
  }
  const ticks = ticksOf(line);
  const pss = PSS_ROW.exec(rollup)?.groups?.kib;
  if (ticks === undefined || pss === undefined) {
    // A kernel thread or a process past its exit has an empty rollup.
    return unreadable(`${rollupPath} names no proportional share`);
  }
  return {
    kind: "known",
    value: {
      memoryBytes: Number(pss) * BYTES_PER_KIB,
      cpuUserUsec: ticks.user * USEC_PER_TICK,
      cpuSystemUsec: ticks.system * USEC_PER_TICK,
    },
  };
}

/** Every pid the process table lists, in order, or why it cannot be listed. */
function pidsOf(proc: ProcRoot): Read<readonly number[]> {
  let entries: string[];
  try {
    entries = readdirSync(proc.root);
  } catch (error) {
    return unreadable(`${proc.root} cannot be listed: ${codeOf(error) ?? String(error)}`);
  }
  if (proc.identity === undefined || identityOf(proc.root) !== proc.identity) {
    return unreadable(`${proc.root} is no longer the process table it was`);
  }
  const pids = entries.filter((entry) => POSITIVE_ID.test(entry)).map(Number);
  return { kind: "known", value: pids.sort((left, right) => left - right) };
}

/** The listed pids whose own entry passes `isListed`; one that ended while the table was read is left out. */
function listed(proc: ProcRoot, isListed: (pid: number) => boolean): Read<readonly number[]> {
  const pids = pidsOf(proc);
  if (pids.kind !== "known") {
    return pids;
  }
  return { kind: "known", value: pids.value.filter(isListed) };
}

/** Whether `pid` lives on the terminal `device`, by its stat line. */
function isOnTerminal(proc: ProcRoot, request: { readonly pid: number; readonly device: number }): boolean {
  try {
    const fact = factOf(request.pid, boundedRead(`${proc.root}/${request.pid}/stat`));
    return fact.kind === "known" && fact.value.terminal === request.device;
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/** Whether `pid` runs as `user`, by the owner of its /proc entry, which is the process's effective user. */
function isOfUser(proc: ProcRoot, request: { readonly pid: number; readonly user: number }): boolean {
  try {
    return statSync(`${proc.root}/${request.pid}`).uid === request.user;
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/** `pid`'s fact, from its stat line. */
function factAt(proc: ProcRoot, pid: number): Read<ProcessFact> {
  const path = `${proc.root}/${pid}/stat`;
  let line: string;
  try {
    line = boundedRead(path);
  } catch (error) {
    return failedRead(error, { proc, path });
  }
  return factOf(pid, line);
}

/** `pid`'s identity, from the same stat line: Linux shows every user's, so it reads as the fact does. */
function identityAt(proc: ProcRoot, pid: number): Read<ProcessIdentity> {
  const fact = factAt(proc, pid);
  if (fact.kind !== "known") {
    return fact;
  }
  const { start, parent, terminal } = fact.value;
  return { kind: "known", value: { pid, start, parent, terminal } };
}

/** ProcessFacts over `procRoot`, which is /proc but for this adapter's own tests. */
export function createLinuxProcessFacts(options: { readonly procRoot?: string } = {}): ProcessFacts {
  const root = options.procRoot ?? "/proc";
  const foreign = foreignTableOf(root);
  if (foreign !== undefined) {
    return foreign;
  }
  const proc: ProcRoot = { root, identity: identityOf(root) };
  return {
    // proc(5): task/<tid>/children is each thread's own, and a thread made without CLONE_FILES has its own table.
    isReadByThread: true,
    fact: (pid: number): Read<ProcessFact> => factAt(proc, pid),
    identity: (pid: number): Read<ProcessIdentity> => identityAt(proc, pid),
    threads: (pid: number): Read<readonly string[]> => {
      const path = `${root}/${pid}/task`;
      try {
        return { kind: "known", value: readdirSync(path).toSorted() };
      } catch (error) {
        return failedRead(error, { proc, path });
      }
    },
    children: (pid: number): Read<readonly number[]> => childrenOf(proc, pid),
    hasTerminalInputWait: (fact: ProcessFact): boolean => isReadingTerminal(proc, fact),
    openFiles: (pid: number, limit: number): Read<OpenFiles> =>
      descriptorsAt(proc, { pid, limit }, openFilesOf),
    openPaths: (pid: number, limit: number): Read<readonly string[]> =>
      descriptorsAt(proc, { pid, limit }, openPathsOf),
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> =>
      environmentAt(proc, { pid, names }),
    use: (pid: number): Read<ProcessUse> => useOf(proc, pid),
    onTerminal: (device: number): Read<readonly number[]> => {
      if (device === 0) {
        return { kind: "known", value: [] };
      }
      return listed(proc, (pid) => isOnTerminal(proc, { pid, device }));
    },
    ofUser: (): Read<readonly number[]> => {
      const user = process.geteuid?.() ?? process.getuid?.();
      if (user === undefined) {
        return unreadable("this runtime names no user it runs as");
      }
      return listed(proc, (pid) => isOfUser(proc, { pid, user }));
    },
    // Linux's start is clock ticks since boot, as proc(5) writes it, and that is the form Claude Code records; its
    // second as UTC ctime dates it on the wall clock, as ps prints it.
    startAs: linuxStartsAs(root),
  };
}
