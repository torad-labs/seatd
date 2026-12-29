import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { type CreateRepository, declarationFor } from "./_declaration-contract-fixtures.ts";

function defineMarkTests(create: CreateRepository): void {
  test("marks tell each row's folder and last change, as puts, moves and removals leave them", () => {
    const repository = create();
    expect(repository.marks()).toEqual([]);
    repository.put(declarationFor("builder-b", { workDir: "/b" }));
    repository.put(declarationFor("builder-a", { workDir: "/a" }));
    repository.put(declarationFor("builder-c", { workDir: "/c" }));
    repository.put(declarationFor("builder-b", { workDir: "/b2", updatedAt: 2000 }));
    repository.move(seatNamed("builder-a"), declarationFor("builder-d", { workDir: "/a", updatedAt: 3000 }));
    repository.remove(seatNamed("builder-c"));
    // Each store has an order of its own.
    const marks = [...repository.marks()].sort((left, right) => left.seat.localeCompare(right.seat));
    expect(marks).toEqual([
      { seat: seatNamed("builder-b"), workDir: "/b2", updatedAt: 2000 },
      { seat: seatNamed("builder-d"), workDir: "/a", updatedAt: 3000 },
    ]);
  });
}

export { defineMarkTests };
