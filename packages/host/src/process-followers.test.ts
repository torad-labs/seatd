import { expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "./_session-table.ts";
import type { ProcessEvent } from "./process-events.port.ts";
import type { ProcessFacts } from "./process-facts.port.ts";
import { ProcessFollowers } from "./process-followers.ts";

/** What a follower is told of the processes that already run below its root. */

const ROOT = 10;
const CHILD = 11;
const HIDDEN = 12;
const BELOW = 13;
const EXIT_CODE = 7;

/** A host that says no process's folder. */
const noFolder = (): undefined => undefined;

function followed(facts: ProcessFacts): { readonly isWhole: boolean; readonly started: readonly number[] } {
  const heard: ProcessEvent[] = [];
  const followers = new ProcessFollowers(facts, { workDirOf: noFolder });
  const { isWhole } = followers.follow(ROOT, (event: ProcessEvent) => {
    heard.push(event);
  });
  return { isWhole, started: heard.filter(({ kind }) => kind === "started").map(({ pid }) => pid) };
}

function family(): SessionTable {
  const table = createSessionTable();
  table.put({ pid: ROOT });
  table.put({ pid: CHILD, parent: ROOT });
  table.put({ pid: HIDDEN, parent: ROOT });
  return table;
}

/** A host whose family is followed, and the processes of it that a thread still runs in. */
interface Scene {
  readonly table: SessionTable;
  readonly running: Set<number>;
  readonly followers: ProcessFollowers;
}

interface Turn {
  readonly name: string;
  happens(scene: Scene): void;
  readonly told: readonly ProcessEvent[];
  /** Who is followed after it. */
  readonly left: readonly number[];
}

const ENDED = { code: 0, signal: null } as const;
const LAST = { code: EXIT_CODE, signal: null } as const;

const TURNS: readonly Turn[] = [
  {
    name: "exits nobody told of and a reused pid, found by scanning again, twice",
    happens({ table, followers }: Scene): void {
      table.facts.remove(HIDDEN);
      table.restart(CHILD);
      followers.rescan();
      followers.rescan();
    },
    told: [
      { kind: "exited", pid: CHILD, code: null, signal: null },
      { kind: "exited", pid: HIDDEN, code: null, signal: null },
      { kind: "started", pid: CHILD, parent: ROOT, command: "scripted", workDir: null },
    ],
    left: [ROOT, CHILD],
  },
  {
    name: "a process whose first thread ended, which goes on until its last one does",
    happens({ table, running, followers }: Scene): void {
      running.add(CHILD);
      followers.threadEnded(CHILD, { isFirst: false, how: ENDED });
      // The first thread's end leaves a row that reads as no process.
      table.facts.remove(CHILD);
      followers.threadEnded(CHILD, { isFirst: true, how: ENDED });
      followers.threadEnded(CHILD, { isFirst: false, how: ENDED });
      followers.rescan();
      table.put({ pid: BELOW });
      followers.started(CHILD, BELOW);
      running.delete(CHILD);
      followers.threadEnded(CHILD, { isFirst: false, how: LAST });
      followers.threadEnded(CHILD, { isFirst: false, how: ENDED });
    },
    told: [
      { kind: "started", pid: BELOW, parent: CHILD, command: "scripted", workDir: null },
      { kind: "exited", pid: CHILD, ...LAST },
    ],
    left: [ROOT, HIDDEN, BELOW],
  },
  {
    name: "a process that another thread than its first replaced, which ends with the new program's first",
    happens({ table, followers }: Scene): void {
      followers.threadEnded(CHILD, { isFirst: true, how: { code: null, signal: 9 } });
      followers.replaced(CHILD);
      table.facts.remove(CHILD);
      followers.threadEnded(CHILD, { isFirst: false, how: ENDED });
      followers.threadEnded(CHILD, { isFirst: true, how: LAST });
    },
    told: [
      { kind: "replaced", pid: CHILD, command: "scripted", workDir: null },
      { kind: "exited", pid: CHILD, ...LAST },
    ],
    left: [ROOT, HIDDEN],
  },
];

test("each start, replacement and end is told once, whenever and however the host lets it be known", () => {
  for (const { name, happens, told, left } of TURNS) {
    const table = family();
    const running = new Set<number>();
    const heard: ProcessEvent[] = [];
    const followers = new ProcessFollowers(table.facts, {
      workDirOf: noFolder,
      hasRunningThread: (pid: number): boolean => running.has(pid),
    });
    const following = followers.follow(ROOT, (event) => heard.push(event));
    expect(following.isWhole, name).toBe(true);
    expect(heard, name).toMatchObject([
      { kind: "started", pid: CHILD },
      { kind: "started", pid: HIDDEN },
    ]);
    heard.length = 0;
    happens({ table, running, followers });
    expect(heard, name).toEqual([...told]);
    expect(followers.pids, name).toEqual(left);
    following.stop();
    expect(followers.pids, name).toEqual([]);
  }
});

test("a process there that the host will not name makes what was told less than all", () => {
  const { facts } = family();
  const identity: ProcessFacts["identity"] = (pid: number) => {
    if (pid === HIDDEN) {
      return { kind: "unreadable", reason: "refused" };
    }
    return facts.identity(pid);
  };
  expect(followed({ ...facts, identity })).toEqual({ isWhole: false, started: [CHILD] });
});

test("what one becomes just after it was read is told, by a host that tells only of those it was asked about", () => {
  const { facts } = family();
  const asked = new Set<number>();
  const changed: number[] = [];
  const commands = new Map<number, string>();
  // Each goes on to its next program as soon as it has been read.
  const fact: ProcessFacts["fact"] = (pid: number) => {
    const read = facts.fact(pid);
    if (read.kind !== "known") {
      return read;
    }
    const command = commands.get(pid) ?? "sh";
    if (command === "sh") {
      commands.set(pid, "cat");
      if (asked.has(pid)) {
        changed.push(pid);
      }
    }
    return { ...read, value: { ...read.value, command } };
  };
  const followers = new ProcessFollowers(
    { ...facts, fact },
    {
      workDirOf: noFolder,
      ask: (pid: number): void => {
        asked.add(pid);
      },
    },
  );
  const told = new Map<number, string | null>();
  followers.follow(ROOT, (event: ProcessEvent) => {
    if (event.kind !== "exited") {
      told.set(event.pid, event.command);
    }
  });
  for (const pid of changed) {
    followers.replaced(pid);
  }
  expect([...told]).toEqual([
    [CHILD, "cat"],
    [HIDDEN, "cat"],
  ]);
});
