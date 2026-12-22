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

test("everything that runs below the root is told of, and nothing is missing", () => {
  expect(followed(family())).toEqual({ isWhole: true, started: [CHILD, HIDDEN] });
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
