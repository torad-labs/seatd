import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { runDeclarationRepositoryContract } from "./declaration.repository.contract.ts";
import { createDeclarationRepositoryMemory } from "./declaration.repository.memory.ts";
import type { StoredDeclaration } from "./declaration.types.ts";

runDeclarationRepositoryContract("the memory declaration repository", createDeclarationRepositoryMemory);

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat: ${raw}`);
  }
  return parsed.value;
}

function declarationFor(seatRaw: string): StoredDeclaration {
  return {
    seat: seatNamed(seatRaw),
    provider: "claude",
    workDir: "/work",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: 1,
    updatedAt: 1,
  };
}

describe("the memory declaration repository with a damaged row", () => {
  test("a damaged row reads as a failed read for its own seat and does not hide the rows around it", () => {
    const repository = createDeclarationRepositoryMemory();
    repository.put(declarationFor("builder-a"));
    repository.damage(seatNamed("builder-b"), "extra_args is not valid JSON");
    repository.put(declarationFor("builder-c"));

    const read = repository.get(seatNamed("builder-b"));

    expect(read?.ok).toBe(false);
    if (read === undefined || read.ok) {
      throw new Error("the damaged row did not read back as a failed read");
    }
    expect(read.error.seat).toBe(seatNamed("builder-b"));
    expect(read.error.reason).toBe("extra_args is not valid JSON");
    expect(repository.has(seatNamed("builder-b"))).toBe(true);
    expect(repository.list().map((each) => each.ok)).toEqual([true, false, true]);
  });

  test("a damaged row keeps the mark it had", () => {
    const repository = createDeclarationRepositoryMemory();
    repository.put(declarationFor("builder-a"));
    const before = repository.marks();
    repository.damage(seatNamed("builder-a"), "extra_args is not valid JSON");
    expect(repository.marks()).toEqual(before);
  });

  test("remove deletes a damaged row, and putting the seat again stores a whole declaration", () => {
    const repository = createDeclarationRepositoryMemory();
    repository.damage(seatNamed("builder-a"), "extra_args is not valid JSON");

    expect(repository.remove(seatNamed("builder-a"))).toBe(true);
    expect(repository.get(seatNamed("builder-a"))).toBeUndefined();

    repository.put(declarationFor("builder-a"));
    expect(repository.get(seatNamed("builder-a"))?.ok).toBe(true);
  });

  test("put replaces a damaged row in place", () => {
    const repository = createDeclarationRepositoryMemory();
    repository.put(declarationFor("builder-a"));
    repository.damage(seatNamed("builder-b"), "extra_args is not valid JSON");

    repository.put(declarationFor("builder-b"));

    expect(repository.list().map((each) => each.ok)).toEqual([true, true]);
  });
});
