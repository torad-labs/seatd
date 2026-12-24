import { expect, test } from "bun:test";
import { createSessionTable } from "./_session-table.ts";
import type { ProcessEvent } from "./process-events.port.ts";
import type { ProcessFacts } from "./process-facts.port.ts";
import { ProcessFollowers } from "./process-followers.ts";

/** What a follower is told of the processes that already run below its root. */

const ROOT = 10;
const CHILD = 11;
const HIDDEN = 12;

function followed(facts: ProcessFacts): { readonly isWhole: boolean; readonly started: readonly number[] } {
  const heard: ProcessEvent[] = [];
  const { isWhole } = new ProcessFollowers(facts, () => undefined).follow(ROOT, (event: ProcessEvent) => {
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
  const followers = new ProcessFollowers(table.facts, () => undefined);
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
    () => undefined,
    (pid) => asked.add(pid),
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
