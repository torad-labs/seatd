import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import type { ProcessFacts, Read } from "./process-facts.port.ts";

/*
 * A process read through this platform's ProcessFacts while it exits, as a command does in the moment a stop
 * reaches it, read in turn, each order in its turn, until the child's own handle reports its exit. Once one read has
 * found it ended, no read finds it live again and no list holds it, and none fails to say; once its exit is reported,
 * every read finds it ended or does not hold it. A process in its last moment has a definite answer, which a stop gives
 * the person who pressed it. The reading ends at the first read that contradicts an earlier one.
 *
 * What is read is what the port promises of each platform (`process-facts.port.ts`). On macOS, its fact, identity and
 * children, and whether its group, its user's processes and its terminal's list it: the fact and the lists are
 * libproc's and the identity and the group sysctl's `kinfo_proc`, and the kernel takes the task away, so libproc fails
 * with ESRCH, a while before it makes the process a zombie. On Linux, its fact, identity and group, each of its stat
 * line, where it is running until it is a zombie; Linux's other lists name an exited process until it is reaped, and
 * say nothing of its own life there. A list that no longer holds it says nothing of its end either: a session's leader
 * leaves its terminal as it exits, and is not ended for that.
 *
 * Each round of reads is made in one turn of the event loop, and the turn is then given back, so that the end of the
 * reading is the exit's own report and no clock: the kernel's exit goes on between the rounds whatever the test does,
 * and the runtime reaps the process, and reports its exit, only once the system has made it a zombie.
 *
 * The exits are made in batches, each a test under its own limit, so that a slow machine costs each batch its share
 * and never fails the file by their sum.
 */

const factsOfThisPlatform: () => ProcessFacts = ofThisPlatform<() => ProcessFacts>({
  linux: createLinuxProcessFacts,
  darwin: createDarwinProcessFacts,
});
const facts = factsOfThisPlatform();

/**
 * Exits a batch reads, and the batches: together enough that a Mac's reads, before both said one thing, disagreed in
 * most runs of this test. Linux's reads are of one stat line, so one batch shows all that they can say.
 */
const BATCH_EXITS = 40;
const BATCH_COUNT: number = ofThisPlatform({ linux: 1, darwin: 4 });
const BATCHES: readonly number[] = Array.from(
  { length: BATCH_COUNT },
  (_unused: unknown, at: number): number => at + 1,
);
/**
 * Waits, without loading the machine and with no child of its own, until it is sent the signal the test ends it with,
 * which it leaves to the kernel: the signal's own action ends it, through the exit any process takes, as the test
 * says. No shell traps the signal, since macOS's bash can lose a signal that reaches it as it starts to wait.
 */
const ENDS_ON_ITS_SIGNAL: readonly string[] = ["sleep", "600"];
const ITS_SIGNAL = "SIGTERM";
const COLUMNS = 80;
const ROWS = 24;

/** What a read says of the process: it lives, it has ended, a list does not hold it, or nothing could be read. */
type Said = "live" | "ended" | "unlisted" | "unsaid";

function saidOf(read: Read<unknown>): Exclude<Said, "unlisted"> {
  if (read.kind === "known") {
    return "live";
  }
  if (read.kind === "absent") {
    return "ended";
  }
  return "unsaid";
}

/** A child read through its exit: its pid, which leads its group, and the device of the terminal it is on. */
interface Watched {
  readonly pid: number;
  readonly device: number;
}

/** What a list says of the watched process: it holds it, it does not, or the list could not be read. */
function listSaid(list: Read<readonly number[]>, pid: number): Exclude<Said, "ended"> {
  if (list.kind !== "known") {
    return "unsaid";
  }
  if (list.value.includes(pid)) {
    return "live";
  }
  return "unlisted";
}

/** One read, named, of the watched process. */
type NamedRead = readonly [string, (watched: Watched) => Said];

/** What every platform promises of a process through its exit. */
const PROCESS_READS: readonly NamedRead[] = [
  ["fact", ({ pid }: Watched): Said => saidOf(facts.fact(pid))],
  ["identity", ({ pid }: Watched): Said => saidOf(facts.identity(pid))],
  ["group", ({ pid }: Watched): Said => listSaid(facts.inGroup(pid), pid)],
];

/** What macOS promises besides: its children, and the lists of live processes. */
const DARWIN_READS: readonly NamedRead[] = [
  ["children", ({ pid }: Watched): Said => saidOf(facts.children(pid))],
  ["user's processes", ({ pid }: Watched): Said => listSaid(facts.ofUser(), pid)],
  ["terminal's processes", ({ pid, device }: Watched): Said => listSaid(facts.onTerminal(device), pid)],
];

const READS: readonly NamedRead[] = ofThisPlatform<readonly NamedRead[]>({
  linux: PROCESS_READS,
  darwin: [...PROCESS_READS, ...DARWIN_READS],
});

/** The reads in the order of `turn`: each read comes first in its turn. */
function inTurn(turn: number): typeof READS {
  const first = turn % READS.length;
  return [...READS.slice(first), ...READS.slice(0, first)];
}

/** A child of the test's, and whether its own handle has reported its exit yet. */
interface Released {
  readonly child: Bun.Subprocess;
  isExited: boolean;
}

/** Gives the turn back to the event loop, so that what is due, the child's exit among it, is handled. */
function nextTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** The watched process once every read finds it live on the terminal it was started on. */
function liveNow(pid: number): Watched | undefined {
  const identity = facts.identity(pid);
  if (identity.kind !== "known" || identity.value.terminal === 0) {
    return undefined;
  }
  const watched = { pid, device: identity.value.terminal };
  if (!READS.every(([, read]) => read(watched) === "live")) {
    return undefined;
  }
  return watched;
}

/** Reads the child until every read finds it live: it runs, on its terminal, leading its group. */
async function untilLive(released: Released): Promise<Watched> {
  for (;;) {
    const watched = liveNow(released.child.pid);
    if (watched !== undefined) {
      return watched;
    }
    if (released.isExited) {
      throw new Error(`process ${released.child.pid} ended before every read found it live`);
    }
    await nextTurn();
  }
}

/** What the read `name` said against the reads that found the process ended before it, when it contradicts them. */
function contradictionOf(ended: Set<string>, name: string, said: Said): string | undefined {
  if (said === "unsaid" || (said === "live" && ended.size > 0)) {
    return `${name} said ${said} once ${[...ended].join(" and ")} had said ended`;
  }
  if (said === "ended") {
    ended.add(name);
  }
  return undefined;
}

/**
 * Reads the process in turn, each read against an earlier one as it was read, until one contradicts them or the
 * child's own handle reports its exit, however long that takes; then every read once more, each of which must find it
 * ended or not hold it. The first contradiction, or nothing.
 */
async function contradictionReading(watched: Watched, released: Released): Promise<string | undefined> {
  const ended = new Set<string>();
  for (let turn = 0; !released.isExited; turn += 1) {
    for (const [name, read] of inTurn(turn)) {
      const contradiction = contradictionOf(ended, name, read(watched));
      if (contradiction !== undefined) {
        return contradiction;
      }
    }
    await nextTurn();
  }
  for (const [name, read] of READS) {
    const said = read(watched);
    if (said === "live" || said === "unsaid") {
      return `${name} said ${said} once the child's exit was reported`;
    }
  }
  return undefined;
}

/** One child, read from the signal that begins its exit to the exit's report: the first contradiction, or nothing. */
async function oneExitRead(): Promise<string | undefined> {
  // On a terminal of its own, which makes it the leader of a session and of a group of its own.
  const child = Bun.spawn([...ENDS_ON_ITS_SIGNAL], {
    terminal: { cols: COLUMNS, rows: ROWS, data: (): void => undefined },
  });
  const released: Released = { child, isExited: false };
  const exited = child.exited.then((): void => {
    released.isExited = true;
  });
  try {
    const watched = await untilLive(released);
    // Sent in the turn that reads: the exit is read from its start.
    child.kill(ITS_SIGNAL);
    return await contradictionReading(watched, released);
  } finally {
    child.kill("SIGKILL");
    await exited;
    child.terminal?.close();
  }
}

test.each(BATCHES)(
  "a process ending by itself is never read live, nor held by a list, once a read has found it ended: batch %d",
  async (): Promise<void> => {
    let contradiction: string | undefined;
    for (let exit = 0; exit < BATCH_EXITS && contradiction === undefined; exit += 1) {
      const said = await oneExitRead();
      if (said !== undefined) {
        contradiction = `exit ${exit}: ${said}`;
      }
    }
    expect(contradiction).toBeUndefined();
  },
);
