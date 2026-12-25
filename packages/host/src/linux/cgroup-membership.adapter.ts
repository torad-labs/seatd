import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type {
  ContainmentKey,
  ContainmentMembership,
  MemberBudget,
  Members,
  Membership,
} from "../containment-membership.port.ts";
import type { Read } from "../process-facts.port.ts";
import { scopeCgroupPathOf } from "./cgroup-path.ts";
import { boundedRead, codeOf } from "./proc-root.ts";
import { factOf } from "./stat-line.ts";

/*
 * ContainmentMembership on Linux, where a seat's containment is a systemd scope's cgroup (cgroups(7)). A process is in
 * it when its own `/proc/<pid>/cgroup` names the scope at the place the leader's does. Reads are synchronous, as the
 * scan reads a scope twice and compares, and node:fs is the one way Bun reads a file synchronously
 * (11-bun-native-policy.md).
 *
 * A seat's leader is the `systemd-run` that starts its scope: it starts where its parent is, asks systemd for the
 * scope, and is moved into it only once systemd has made it, then becomes the program. Until then its record names its
 * parent's cgroup. That alone proves nothing, as almost every process is where its parent is, so a leader is
 * `entering` only while it is also still `systemd-run` by its executable, or not yet: the fork its parent made, which
 * runs its parent's executable until it runs `systemd-run`. A process changes its executable only by running another
 * program, never by naming itself. Any other leader proven outside its scope is `outside`.
 */

/** The nested cgroups one read of a scope walks at most. */
const MAX_GROUPS = 128;
const POSITIVE_ID = /^[1-9]\d*$/u;
const SPACE = /\s+/u;
const UNIFIED_RECORD = "0::/";
/** The program a scope's leader is until it has moved itself into the scope and become the seat's program. */
const SCOPE_WRAPPER = "systemd-run";
/** What proc(5) appends to `/proc/<pid>/exe` once the file the process runs was replaced, as an upgrade does. */
const REPLACED_MARK = / \(deleted\)$/u;

/** The pids `cgroup.procs` lists, sorted and once each; anything else in it is no list this reader trusts. */
function processIds(contents: string): number[] {
  const trimmed = contents.trim();
  if (trimmed === "") {
    return [];
  }
  const ids = trimmed.split(SPACE);
  if (ids.some((id) => !(POSITIVE_ID.test(id) && Number.isSafeInteger(Number(id))))) {
    throw new Error("process ids are unreadable");
  }
  return [...new Set(ids.map(Number))].sort((left, right) => left - right);
}

/** Every pid in `folder` and the cgroups nested in it, within the budget, or a throw that says which ran out. */
function memberPids(folder: string, budget: MemberBudget): number[] {
  const pending = [folder];
  const pids = new Set<number>();
  for (const group of pending) {
    if (pending.length > MAX_GROUPS) {
      throw new Error("the scope holds more cgroups than its budget can read");
    }
    for (const pid of processIds(readFileSync(`${group}/cgroup.procs`, "utf8"))) {
      pids.add(pid);
    }
    if (pids.size > budget.processes) {
      throw new Error("the scope holds more than its budget can read");
    }
    for (const entry of readdirSync(group, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        pending.push(`${group}/${entry.name}`);
      }
    }
  }
  return [...pids].sort((left, right) => left - right);
}

/** The unified hierarchy's line of a process's record, or undefined where it has none. */
function unifiedOf(records: string): string | undefined {
  return records
    .trim()
    .split("\n")
    .find((line) => line.startsWith(UNIFIED_RECORD));
}

/**
 * Whether a process's own record proves it elsewhere than scope `id`: a unified record that climbs with no `..` and has
 * no segment of the scope's name. Anything else, as the scope's name at another place, proves neither.
 */
function isProvenElsewhere(records: string, id: string): boolean {
  const unified = unifiedOf(records);
  if (unified === undefined) {
    return false;
  }
  const segments = unified.slice(UNIFIED_RECORD.length - 1).split("/");
  return !(segments.includes("..") || segments.includes(id));
}

const UNREADABLE_CGROUP_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ESRCH",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  // An executable's path, or a cgroup's, longer than PATH_MAX.
  "ENAMETOOLONG",
]);

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isUnreadableCgroup(error: unknown): boolean {
  const code = codeOf(error);
  return code !== undefined && UNREADABLE_CGROUP_CODES.has(code);
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function optionalRecordsAt(procRoot: string, pid: number): string | undefined {
  try {
    return readFileSync(`${procRoot}/${pid}/cgroup`, "utf8");
  } catch (error) {
    if (isUnreadableCgroup(error)) {
      return undefined;
    }
    throw error;
  }
}

/** The process that is `pid`'s parent now, from its stat line, or undefined where that cannot be read. */
function parentAt(procRoot: string, pid: number): number | undefined {
  let line: string;
  try {
    line = boundedRead(`${procRoot}/${pid}/stat`);
  } catch (error) {
    if (isUnreadableCgroup(error)) {
      return undefined;
    }
    throw error;
  }
  const fact = factOf(pid, line);
  if (fact.kind !== "known") {
    return undefined;
  }
  return fact.value.parent;
}

/** The program `pid` runs, by its executable's path without the mark of a replaced file; undefined where unreadable. */
function executableAt(procRoot: string, pid: number): string | undefined {
  try {
    return readlinkSync(`${procRoot}/${pid}/exe`).replace(REPLACED_MARK, "");
  } catch (error) {
    if (isUnreadableCgroup(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether `pid`, which ran `executable` when it was first read and whose record is `records`, is a launch still
 * entering its scope. It is in the cgroup it was started in, its parent's, as a process starts where its parent is,
 * and it is the scope wrapper or has not run it yet: a fork of its parent that has run nothing, whose executable is
 * still its parent's. A parent that cannot be read, or that is elsewhere, shows neither.
 */
function isEntering(procRoot: string, pid: number, executable: string | undefined, records: string): boolean {
  if (executable === undefined) {
    return false;
  }
  const parent = parentAt(procRoot, pid);
  if (parent === undefined) {
    return false;
  }
  const parentRecords = optionalRecordsAt(procRoot, parent);
  const own = unifiedOf(records);
  if (parentRecords === undefined || own === undefined || own !== unifiedOf(parentRecords)) {
    return false;
  }
  const isWrapper = executable.slice(executable.lastIndexOf("/") + 1) === SCOPE_WRAPPER;
  return isWrapper || executable === executableAt(procRoot, parent);
}

function memberPlacement(
  procRoot: string,
  containment: ContainmentKey,
  pid: number,
): Exclude<Membership, "entering"> {
  const { id } = containment;
  const leaderRecords = optionalRecordsAt(procRoot, containment.leader);
  if (leaderRecords === undefined) {
    return "unknown";
  }
  const leaderPath = scopeCgroupPathOf(leaderRecords, id);
  if (!leaderPath.ok) {
    return "unknown";
  }
  const records = optionalRecordsAt(procRoot, pid);
  if (records === undefined) {
    return "unknown";
  }
  const path = scopeCgroupPathOf(records, id);
  if (path.ok && path.value === leaderPath.value) {
    return "inside";
  }
  if (!path.ok && isProvenElsewhere(records, id)) {
    return "outside";
  }
  return "unknown";
}

/**
 * ContainmentMembership over `procRoot` and `cgroupRoot`, which are /proc and /sys/fs/cgroup but for this adapter's
 * own tests. A process does not leave its cgroup by starting a session or losing its parent, as it leaves a terminal
 * session, so `canLeave` is false. It can still write itself into another cgroup it may write to, as a seat's own
 * program can, so membership proves where a process is now, never that it stayed.
 */
export function createCgroupMembership(
  options: { readonly procRoot?: string; readonly cgroupRoot?: string } = {},
): ContainmentMembership {
  const procRoot = options.procRoot ?? "/proc";
  const cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
  const recordsOf = (pid: number): string => readFileSync(`${procRoot}/${pid}/cgroup`, "utf8");
  /** The scope's cgroup folder as the leader's own record names it; a leader outside it throws why. */
  const folderOf = ({ id, leader }: ContainmentKey): string => {
    const path = scopeCgroupPathOf(recordsOf(leader), id);
    if (!path.ok) {
      throw new Error(path.error);
    }
    return `${cgroupRoot}${path.value}`;
  };
  /**
   * The leader's own placement, from its own record: inside where it names the scope, entering where it is still the
   * wrapper in the cgroup it was started in, outside where it proves another group or the process has ended, and
   * unknown for a pid that names no process or a record that proves neither.
   */
  const leaderPlacement = (id: string, pid: number): Membership => {
    if (pid <= 0) {
      return "unknown";
    }
    // The executable is read before the record, and that order is the proof. A launch runs the wrapper, and systemd
    // moves the wrapper into the scope before the wrapper runs the program, so a leader that was still the wrapper, or
    // not yet it, when its executable was read and runs the program by the time its record is read was moved before
    // that read, and its record names the scope. Read the other way, a move and the program between the two reads
    // would show the program where the wrapper was started: no wrapper in its parent's group, outside, for a leader
    // that only went in.
    const executable = executableAt(procRoot, pid);
    let records: string;
    try {
      records = recordsOf(pid);
    } catch (error) {
      if (isMissingFile(error)) {
        return "outside";
      }
      return "unknown";
    }
    if (scopeCgroupPathOf(records, id).ok) {
      return "inside";
    }
    if (!isProvenElsewhere(records, id)) {
      return "unknown";
    }
    if (isEntering(procRoot, pid, executable, records)) {
      return "entering";
    }
    return "outside";
  };
  return {
    canLeave: false,
    members: (containment: ContainmentKey, budget: MemberBudget): Read<Members> => {
      try {
        const folder = folderOf(containment);
        const record = statSync(folder, { bigint: true });
        const pids = memberPids(folder, budget);
        if (!pids.includes(containment.leader)) {
          return { kind: "unreadable", reason: "the scope scan did not include the leader" };
        }
        return { kind: "known", value: { mark: `${record.dev}:${record.ino}`, pids } };
      } catch (error) {
        return { kind: "unreadable", reason: reasonOf(error) };
      }
    },
    membership: (containment: ContainmentKey, pid: number): Membership => {
      if (pid === containment.leader) {
        return leaderPlacement(containment.id, pid);
      }
      return memberPlacement(procRoot, containment, pid);
    },
  };
}
