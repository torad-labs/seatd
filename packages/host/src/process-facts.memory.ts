import type {
  OpenFile,
  OpenFiles,
  ProcessCpu,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "./process-facts.port.ts";
import { startAsItself } from "./process-start.ts";

/** An open file whose path the host can say, as every scripted one is. */
type NamedFile = OpenFile & { readonly path: string };

interface Entry {
  readonly fact: ProcessFact;
  readonly holds: MemoryProcess;
}

/** What a scripted process uses when the test gives it nothing. */
const IDLE_USE: ProcessUse = { memoryBytes: 0, cpuUserUsec: 0, cpuSystemUsec: 0 };

/** The table's processes by pid. */
type Table = Map<number, Entry>;

/** The pids of the entries `isListed` keeps, sorted. */
function pidsWhere(table: Table, isListed: (entry: Entry) => boolean): Read<readonly number[]> {
  const pids = [...table.values()]
    .filter(isListed)
    .map((entry) => entry.fact.pid)
    .sort((left, right) => left - right);
  return { kind: "known", value: pids };
}

/**
 * The pids of group `pgid`, whoever they run as. A process whose identity is refused is one whose group no host can
 * read, so the list is unreadable: it may be in the group.
 */
function groupOf(table: Table, pgid: number): Read<readonly number[]> {
  const hidden = [...table.values()].find((entry) => entry.holds.unreadable?.includes("identity") === true);
  if (hidden !== undefined) {
    return { kind: "unreadable", reason: `the table refuses the group of ${hidden.fact.pid}` };
  }
  return pidsWhere(table, (entry) => entry.fact.group === pgid);
}

/** What a read of `read` of `pid` answers: absent or refused, or what `answer` makes of its entry. */
function readOf<Value>(
  table: Table,
  request: { readonly pid: number; readonly read: MemoryRead },
  answer: (entry: Entry) => Read<Value>,
): Read<Value> {
  const entry = table.get(request.pid);
  if (entry === undefined) {
    return { kind: "absent" };
  }
  if (entry.holds.unreadable?.includes(request.read) === true) {
    return { kind: "unreadable", reason: `the table refuses ${request.read} for ${request.pid}` };
  }
  return answer(entry);
}

function known<Value>(value: Value): Read<Value> {
  return { kind: "known", value };
}

/** Its open files, or unreadable past the limit. */
function openFilesIn(entry: Entry, limit: number): Read<OpenFiles> {
  const files = entry.holds.openFiles ?? [];
  if (files.length > limit) {
    return { kind: "unreadable", reason: `${entry.fact.pid} holds more than ${limit} descriptors` };
  }
  return known({ files, descriptors: files.length });
}

/** The paths its open files name, or unreadable past the limit. */
function pathsIn(entry: Entry, limit: number): Read<readonly string[]> {
  const files = openFilesIn(entry, limit);
  if (files.kind !== "known") {
    return files;
  }
  return known((entry.holds.openFiles ?? []).map((file) => file.path));
}

/** The reads a scripted process can be made to refuse, as a hidden or racing entry on a real host would. */
export type MemoryRead =
  | "fact"
  | "identity"
  | "threads"
  | "children"
  | "openFiles"
  | "openPaths"
  | "environment"
  | "use"
  | "cpu";

/** What a scripted process holds beyond its fact. Its children are the processes whose parent it is. */
export interface MemoryProcess {
  /** One thread, its own pid, when none is given, as a single-threaded process on Linux. */
  readonly threads?: readonly string[];
  readonly openFiles?: readonly NamedFile[];
  readonly environment?: Readonly<Record<string, string>>;
  /** Whether the host proves it blocked reading its terminal. */
  readonly isReadingTerminal?: boolean;
  /** Whether the host translates it from another processor's code. */
  readonly isTranslated?: boolean;
  /** What it uses; nothing unless given. */
  readonly use?: ProcessUse;
  /** Whether it runs as another user, so the table's `ofUser` leaves it out. */
  readonly isOtherUser?: boolean;
  /**
   * The reads that answer `unreadable` for it. Refusing `fact` alone leaves its identity known, as macOS does for
   * another user's process.
   */
  readonly unreadable?: readonly MemoryRead[];
}

/** A scripted process table: a real ProcessFacts whose processes a test puts, changes and removes. */
export interface ProcessFactsMemory extends ProcessFacts {
  /** Puts this process in the table, replacing what was there under its pid. */
  put(fact: ProcessFact, holds?: MemoryProcess): void;
  remove(pid: number): void;
}

/** A scripted table. */
export function createProcessFactsMemory(): ProcessFactsMemory {
  const table: Table = new Map();
  return {
    fact: (pid: number): Read<ProcessFact> =>
      readOf(table, { pid, read: "fact" }, (entry) => known(entry.fact)),
    identity: (pid: number): Read<ProcessIdentity> =>
      readOf(table, { pid, read: "identity" }, ({ fact }) =>
        known({ pid: fact.pid, start: fact.start, parent: fact.parent, terminal: fact.terminal }),
      ),
    threads: (pid: number): Read<readonly string[]> =>
      readOf(table, { pid, read: "threads" }, (entry) => known(entry.holds.threads ?? [String(pid)])),
    children: (pid: number): Read<readonly number[]> =>
      readOf(table, { pid, read: "children" }, () => pidsWhere(table, (entry) => entry.fact.parent === pid)),
    hasTerminalInputWait: (fact: ProcessFact): boolean =>
      table.get(fact.pid)?.holds.isReadingTerminal === true,
    isTranslated: (pid: number): boolean => table.get(pid)?.holds.isTranslated === true,
    openFiles: (pid: number, limit: number): Read<OpenFiles> =>
      readOf(table, { pid, read: "openFiles" }, (entry) => openFilesIn(entry, limit)),
    openPaths: (pid: number, limit: number): Read<readonly string[]> =>
      readOf(table, { pid, read: "openPaths" }, (entry) => pathsIn(entry, limit)),
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> =>
      readOf(table, { pid, read: "environment" }, (entry) => {
        const variables = new Map(Object.entries(entry.holds.environment ?? {}));
        return known(new Map(names.map((name) => [name, variables.get(name)])));
      }),
    use: (pid: number): Read<ProcessUse> =>
      readOf(table, { pid, read: "use" }, (entry) => known(entry.holds.use ?? IDLE_USE)),
    cpu: (pid: number): Read<ProcessCpu> =>
      readOf(table, { pid, read: "cpu" }, ({ holds }) => {
        const { cpuUserUsec, cpuSystemUsec } = holds.use ?? IDLE_USE;
        return known({ cpuUserUsec, cpuSystemUsec });
      }),
    onTerminal: (device: number): Read<readonly number[]> =>
      pidsWhere(table, (entry) => device !== 0 && entry.fact.terminal === device),
    ofUser: (): Read<readonly number[]> => pidsWhere(table, (entry) => entry.holds.isOtherUser !== true),
    inGroup: (pgid: number): Read<readonly number[]> => groupOf(table, pgid),
    startAs: startAsItself,
    put: (fact: ProcessFact, holds: MemoryProcess = {}): void => {
      table.set(fact.pid, { fact, holds });
    },
    remove: (pid: number): void => {
      table.delete(pid);
    },
  };
}
