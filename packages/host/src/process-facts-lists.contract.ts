import { expect, test } from "bun:test";
import { inWorld, known, type Run } from "./_process-facts-run.ts";
import type { Read } from "./process-facts.port.ts";
import type { ProcessWorld } from "./process-world.types.ts";

/*
 * What every ProcessFacts lists (process-facts.contract.ts): this user's processes, and a group's, whoever runs them.
 */

/** The host's first process, which another user runs (root, on Linux and macOS) and which leads its own group. */
const FIRST_PROCESS = 1;

function listOf(read: Read<readonly number[]>): readonly number[] {
  if (read.kind !== "known") {
    throw new Error(`expected a known list, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

export function listTests(makeWorld: () => ProcessWorld): void {
  test("every process of the user lists the test's own process and its child, sorted, and not a reaped one", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      const ended = await run.start("sleeping");
      await ended.end();
      const listed = listOf(run.world.facts.ofUser());
      expect(listed).toEqual(expect.arrayContaining([child.parent, child.pid]));
      expect(listed).not.toContain(ended.pid);
      expect(listed).toEqual(listed.toSorted((left, right) => left - right));
    }));

  test("a group lists each live process in it, another user's too, and none once its one process is reaped", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("on-terminal");
      const { group } = known(run.world.facts.fact(child.pid));
      expect(listOf(run.world.facts.inGroup(group))).toEqual([child.pid]);
      expect(listOf(run.world.facts.inGroup(FIRST_PROCESS))).toContain(FIRST_PROCESS);
      await child.end();
      expect(listOf(run.world.facts.inGroup(group))).toEqual([]);
    }));
}
