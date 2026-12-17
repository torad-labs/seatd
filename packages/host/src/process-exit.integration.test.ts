import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import type { ProcessFacts, Read } from "./process-facts.port.ts";

/*
 * A process read through this platform's ProcessFacts while it ends by itself, as a command does in the moment a stop
 * reaches it: its fact, its identity, its children, and whether its group, its user's processes and its terminal's
 * list it, read in turn, each order in its turn, until every read has found it ended or no list holds it. Once one
 * read has found it ended, no read finds it live again and no list holds it, and none fails to say: a process in its
 * last moment has a definite answer, which a stop gives the person who pressed it. A list that no longer holds it says
 * nothing of its end: a session's leader leaves its terminal as it exits, and is not ended for that. A parent's list of
 * its children is not among the reads: it names a child until the child is reaped, which is the parent's to do.
 *
 * On Linux every read is of the process's stat line, where it is running until it is a zombie. On macOS the fact is
 * libproc's and the identity and the group are sysctl's `kinfo_proc`, and the kernel takes the task away, so libproc
 * fails with ESRCH, a while before it makes the process a zombie. The reads are made in one turn of the event loop, so
 * the runtime reaps nothing while they are made, and the process is read through its whole exit up to the zombie the
 * system keeps until it is reaped.
 */

const factsOfThisPlatform: () => ProcessFacts = ofThisPlatform<() => ProcessFacts>({
  linux: createLinuxProcessFacts,
  darwin: createDarwinProcessFacts,
});
const facts = factsOfThisPlatform();

/** Exits read: enough that a Mac's reads, before both said one thing, disagreed in most runs of this test. */
const EXITS = 160;
/** The longest one stage of a child is read for: far past the few milliseconds a shell takes to start or to end. */
const READ_FOR_MS = 2000;
/** Spins until it is sent the signal the test ends it with, then ends by itself: its exit begins when the test says. */
const ENDS_ON_ITS_SIGNAL = "trap 'exit 0' USR1; while :; do :; done";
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

/** Each read, named, of the watched process. */
const READS: readonly (readonly [string, (watched: Watched) => Said])[] = [
  ["fact", ({ pid }: Watched): Said => saidOf(facts.fact(pid))],
  ["identity", ({ pid }: Watched): Said => saidOf(facts.identity(pid))],
  ["children", ({ pid }: Watched): Said => saidOf(facts.children(pid))],
  ["group", ({ pid }: Watched): Said => listSaid(facts.inGroup(pid), pid)],
  ["user's processes", ({ pid }: Watched): Said => listSaid(facts.ofUser(), pid)],
  ["terminal's processes", ({ pid, device }: Watched): Said => listSaid(facts.onTerminal(device), pid)],
];

/** The reads in the order of `turn`: each read comes first in its turn. */
function inTurn(turn: number): typeof READS {
  const first = turn % READS.length;
  return [...READS.slice(first), ...READS.slice(0, first)];
}

/** Reads `pid` until every read finds it live on the terminal it was started on; that terminal's device. */
function untilLive(pid: number): Watched {
  const until = performance.now() + READ_FOR_MS;
  for (;;) {
    const identity = facts.identity(pid);
    if (identity.kind === "known" && identity.value.terminal !== 0) {
      const watched = { pid, device: identity.value.terminal };
      if (READS.every(([, read]) => read(watched) === "live")) {
        return watched;
      }
    }
    if (performance.now() > until) {
      throw new Error(`process ${pid} was not read live by every read in ${READ_FOR_MS} ms`);
    }
  }
}

/** What the reads have said so far: the reads that found the process ended, or ended or not listed, and contradictions. */
interface Reading {
  readonly contradictions: string[];
  readonly ended: Set<string>;
  readonly over: Set<string>;
}

/** Notes what the read `name` said, against what the reads before it said. */
function note(reading: Reading, name: string, said: Said): void {
  if (said === "unsaid" || (said === "live" && reading.ended.size > 0)) {
    reading.contradictions.push(
      `${name} said ${said} once ${[...reading.ended].join(" and ")} had said ended`,
    );
  }
  if (said === "ended") {
    reading.ended.add(name);
  }
  if (said === "ended" || said === "unlisted") {
    reading.over.add(name);
  }
}

/**
 * Reads the process in turn until every read has found it ended or no longer holds it; each read against an earlier
 * one, as it was read.
 */
function contradictionsReading(watched: Watched): readonly string[] {
  const reading: Reading = { contradictions: [], ended: new Set(), over: new Set() };
  const until = performance.now() + READ_FOR_MS;
  for (let turn = 0; reading.over.size < READS.length && performance.now() < until; turn += 1) {
    for (const [name, read] of inTurn(turn)) {
      note(reading, name, read(watched));
    }
  }
  if (reading.over.size < READS.length) {
    reading.contradictions.push(`only ${[...reading.over].join(" and ")} found it over in ${READ_FOR_MS} ms`);
  }
  return reading.contradictions;
}

test("a process ending by itself is never read live, nor held by a list, once a read has found it ended", async () => {
  const contradictions: string[] = [];
  for (let exit = 0; exit < EXITS; exit += 1) {
    // On a terminal of its own, which makes it the leader of a session and of a group of its own.
    const child = Bun.spawn(["bash", "-c", ENDS_ON_ITS_SIGNAL], {
      terminal: { cols: COLUMNS, rows: ROWS, data: (): void => undefined },
    });
    try {
      const watched = untilLive(child.pid);
      // Sent in the turn that reads: the exit is read from its start, with nothing reaped meanwhile.
      child.kill("SIGUSR1");
      contradictions.push(...contradictionsReading(watched).map((said) => `exit ${exit}: ${said}`));
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      child.terminal?.close();
    }
  }
  expect(contradictions).toEqual([]);
});
