import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import type { ProcessFacts, Read } from "./process-facts.port.ts";

/*
 * A process read through this platform's ProcessFacts while it ends by itself, as a command does in the moment a stop
 * reaches it: its fact, its identity, and whether its group lists it, read in turn, each order in its turn, until every
 * read has found it ended. Once one read has found it ended, no read finds it live again, and none fails to say: a
 * process in its last moment has a definite answer, which a stop gives the person who pressed it.
 *
 * On Linux every read is of the one stat line, where a process is running until it is a zombie. On macOS the fact is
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
const EXITS = 64;
/** The longest one stage of a child is read for: far past the few milliseconds a shell takes to start or to end. */
const READ_FOR_MS = 2000;
/** Spins until it is sent the signal the test ends it with, then ends by itself: its exit begins when the test says. */
const ENDS_ON_ITS_SIGNAL = "trap 'exit 0' USR1; while :; do :; done";

type Said = "live" | "ended" | "unsaid";

function saidOf(read: Read<unknown>): Said {
  if (read.kind === "known") {
    return "live";
  }
  if (read.kind === "absent") {
    return "ended";
  }
  return "unsaid";
}

function groupSaid(pid: number): Said {
  const members = facts.inGroup(pid);
  if (members.kind !== "known") {
    return "unsaid";
  }
  if (members.value.includes(pid)) {
    return "live";
  }
  return "ended";
}

/** Each read, named, of a `pid` that leads its own group. */
const READS: readonly (readonly [string, (pid: number) => Said])[] = [
  ["fact", (pid: number): Said => saidOf(facts.fact(pid))],
  ["identity", (pid: number): Said => saidOf(facts.identity(pid))],
  ["group", groupSaid],
];

/** The reads in the order of `turn`: each read comes first in its turn. */
function inTurn(turn: number): typeof READS {
  const first = turn % READS.length;
  return [...READS.slice(first), ...READS.slice(0, first)];
}

/** Reads `pid` until every read finds it live: it runs, and leads the group it was started in. */
function untilLive(pid: number): void {
  const until = performance.now() + READ_FOR_MS;
  while (!READS.every(([, read]) => read(pid) === "live")) {
    if (performance.now() > until) {
      throw new Error(`process ${pid} was not read live by every read in ${READ_FOR_MS} ms`);
    }
  }
}

/** Reads `pid` in turn until every read has found it ended; each read against an earlier one, as it was read. */
function contradictionsReading(pid: number): readonly string[] {
  const contradictions: string[] = [];
  const ended = new Set<string>();
  const until = performance.now() + READ_FOR_MS;
  for (let turn = 0; ended.size < READS.length && performance.now() < until; turn += 1) {
    for (const [name, read] of inTurn(turn)) {
      const said = read(pid);
      if (said === "unsaid" || (said === "live" && ended.size > 0)) {
        contradictions.push(`${name} said ${said} once ${[...ended].join(" and ")} had said ended`);
      }
      if (said === "ended") {
        ended.add(name);
      }
    }
  }
  if (ended.size < READS.length) {
    contradictions.push(`only ${[...ended].join(" and ")} found it ended in ${READ_FOR_MS} ms`);
  }
  return contradictions;
}

test("a process ending by itself is read live until a read finds it ended, and ended by every read after", async () => {
  const contradictions: string[] = [];
  for (let exit = 0; exit < EXITS; exit += 1) {
    const child = Bun.spawn(["bash", "-c", ENDS_ON_ITS_SIGNAL], {
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      untilLive(child.pid);
      // Sent in the turn that reads: the exit is read from its start, with nothing reaped meanwhile.
      child.kill("SIGUSR1");
      contradictions.push(...contradictionsReading(child.pid).map((said) => `exit ${exit}: ${said}`));
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
  expect(contradictions).toEqual([]);
});
