import { expect, test } from "bun:test";
import { type CreateRepository, declarationFor, seatNamed } from "./_declaration-contract-fixtures.ts";

function defineMarkTests(create: CreateRepository): void {
  test("marks tell each row's folder and last change in insertion order, as each put, move and removal leaves them", () => {
    const repository = create();
    const told = (): readonly string[] =>
      repository.marks().map(({ seat, workDir, updatedAt }) => `${seat} ${workDir} ${updatedAt}`);
    expect(told()).toEqual([]);
    repository.put(declarationFor("builder-b", { workDir: "/b" }));
    expect(told()).toEqual(["builder-b /b 1000"]);
    repository.insertIfAbsent(declarationFor("builder-a", { workDir: "/a" }));
    expect(told()).toEqual(["builder-b /b 1000", "builder-a /a 1000"]);
    repository.put(declarationFor("builder-b", { workDir: "/b2", updatedAt: 2000 }));
    expect(told()).toEqual(["builder-b /b2 2000", "builder-a /a 1000"]);
    repository.move(seatNamed("builder-a"), declarationFor("builder-c", { workDir: "/a", updatedAt: 3000 }));
    expect(told()).toEqual(["builder-b /b2 2000", "builder-c /a 3000"]);
    repository.remove(seatNamed("builder-b"));
    expect(told()).toEqual(["builder-c /a 3000"]);
  });
}

export { defineMarkTests };
