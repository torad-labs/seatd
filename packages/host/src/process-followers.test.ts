import { expect, test } from "bun:test";
import { createSessionTable } from "./_session-table.ts";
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

function family(): ProcessFacts {
  const table = createSessionTable();
  table.put({ pid: ROOT });
  table.put({ pid: CHILD, parent: ROOT });
  table.put({ pid: HIDDEN, parent: ROOT });
  return table.facts;
}

test("a rescan reports missed exits and a reused pid once, without repeating existing starts", () => {
  const table = createSessionTable();
  table.put({ pid: ROOT });
  table.put({ pid: CHILD, parent: ROOT });
  table.put({ pid: HIDDEN, parent: ROOT });
  const heard: ProcessEvent[] = [];
  const followers = new ProcessFollowers(table.facts, { workDirOf: noFolder });
  const following = followers.follow(ROOT, (event) => heard.push(event));
  expect(following.isWhole).toBe(true);
  expect(heard).toMatchObject([
    { kind: "started", pid: CHILD },
    { kind: "started", pid: HIDDEN },
  ]);
  table.facts.remove(HIDDEN);
  table.restart(CHILD);
  followers.rescan();
  followers.rescan();
  expect(heard.slice(2)).toEqual([
    { kind: "exited", pid: CHILD, code: null, signal: null },
    { kind: "exited", pid: HIDDEN, code: null, signal: null },
    { kind: "started", pid: CHILD, parent: ROOT, command: "scripted", workDir: null },
  ]);
  expect(followers.pids).toEqual([ROOT, CHILD]);
  following.stop();
  expect(followers.pids).toEqual([]);
});

test("a process whose first thread ended is followed until its last one does, and told of as gone once", () => {
  const table = createSessionTable();
  table.put({ pid: ROOT });
  table.put({ pid: CHILD, parent: ROOT });
  const running = new Set([CHILD]);
  const heard: ProcessEvent[] = [];
  const followers = new ProcessFollowers(table.facts, {
    workDirOf: noFolder,
    hasRunningThread: (pid: number): boolean => running.has(pid),
  });
  followers.follow(ROOT, (event) => heard.push(event));
  heard.length = 0;
  const ended = { code: 0, signal: null };
  followers.threadEnded(CHILD, { isFirst: false, how: ended });
  // The first thread's end leaves a row that reads as no process.
  table.facts.remove(CHILD);
  followers.threadEnded(CHILD, { isFirst: true, how: ended });
  followers.threadEnded(CHILD, { isFirst: false, how: ended });
  followers.rescan();
  expect(heard).toEqual([]);
  table.put({ pid: BELOW });
  followers.started(CHILD, BELOW);
  running.delete(CHILD);
  const last = { code: EXIT_CODE, signal: null };
  followers.threadEnded(CHILD, { isFirst: false, how: last });
  followers.threadEnded(CHILD, { isFirst: false, how: ended });
  expect(heard).toEqual([
    { kind: "started", pid: BELOW, parent: CHILD, command: "scripted", workDir: null },
    { kind: "exited", pid: CHILD, ...last },
  ]);
});

test("a process that another thread than its first replaced ends with the new program's first", () => {
  const table = createSessionTable();
  table.put({ pid: ROOT });
  table.put({ pid: CHILD, parent: ROOT });
  const heard: ProcessEvent[] = [];
  const followers = new ProcessFollowers(table.facts, {
    workDirOf: noFolder,
    hasRunningThread: (): boolean => false,
  });
  followers.follow(ROOT, (event) => heard.push(event));
  heard.length = 0;
  followers.threadEnded(CHILD, { isFirst: true, how: { code: null, signal: 9 } });
  followers.replaced(CHILD);
  table.facts.remove(CHILD);
  followers.threadEnded(CHILD, { isFirst: false, how: { code: 0, signal: null } });
  followers.threadEnded(CHILD, { isFirst: true, how: { code: EXIT_CODE, signal: null } });
  expect(heard).toEqual([
    { kind: "replaced", pid: CHILD, command: "scripted", workDir: null },
    { kind: "exited", pid: CHILD, code: EXIT_CODE, signal: null },
  ]);
});

test("a process there that the host will not name makes what was told less than all", () => {
  const facts = family();
  const identity: ProcessFacts["identity"] = (pid: number) => {
    if (pid === HIDDEN) {
      return { kind: "unreadable", reason: "refused" };
    }
    return facts.identity(pid);
  };
  expect(followed({ ...facts, identity })).toEqual({ isWhole: false, started: [CHILD] });
});

test("what one becomes just after it was read is told, by a host that tells only of those it was asked about", () => {
  const facts = family();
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
