import { expect, test } from "bun:test";
import { type CreateRepository, declarationFor, seatNamed } from "./_declaration-contract-fixtures.ts";

function defineMarkTests(create: CreateRepository): void {
  test("marks tell each row's folder and last change in insertion order, as puts, moves and removals leave them", () => {
    const repository = create();
    expect(repository.marks()).toEqual([]);
    repository.put(declarationFor("builder-b", { workDir: "/b" }));
    repository.put(declarationFor("builder-a", { workDir: "/a" }));
    repository.put(declarationFor("builder-c", { workDir: "/c" }));
    repository.put(declarationFor("builder-b", { workDir: "/b2", updatedAt: 2000 }));
    repository.move(seatNamed("builder-a"), declarationFor("builder-d", { workDir: "/a", updatedAt: 3000 }));
    repository.remove(seatNamed("builder-c"));
    expect(repository.marks()).toEqual([
      { seat: seatNamed("builder-b"), workDir: "/b2", updatedAt: 2000 },
      { seat: seatNamed("builder-d"), workDir: "/a", updatedAt: 3000 },
    ]);
  });
}

export { defineMarkTests };
