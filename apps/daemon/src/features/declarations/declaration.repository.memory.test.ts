import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { declarationFor } from "./_declaration-contract-fixtures.ts";
import { runDeclarationRepositoryContract } from "./declaration.repository.contract.ts";
import { createDeclarationRepositoryMemory } from "./declaration.repository.memory.ts";

runDeclarationRepositoryContract("the memory declaration repository", createDeclarationRepositoryMemory);

describe("the memory declaration repository with a damaged row", () => {
  test("damaged seats stay occupied until removed or repaired, without disturbing their neighbors", () => {
    const repository = createDeclarationRepositoryMemory();
    const first = declarationFor("builder-a");
    const broken = declarationFor("builder-b");
    const last = declarationFor("builder-c");
    const reason = "extra_args is not valid JSON";
    const failure = { ok: false, error: { seat: broken.seat, reason } } as const;
    repository.put(first);
    repository.damage(broken.seat, reason);
    repository.put(last);

    expect(repository.has(broken.seat)).toBe(true);
    expect(repository.insertIfAbsent(broken)).toBe(false);
    expect(repository.get(broken.seat)).toEqual(failure);
    expect(repository.list()).toEqual([{ ok: true, value: first }, failure, { ok: true, value: last }]);

    repository.put(broken);
    expect(repository.list()).toEqual([first, broken, last].map((value) => ({ ok: true, value })));

    repository.damage(first.seat, reason);
    expect(repository.remove(first.seat)).toBe(true);
    expect(repository.get(first.seat)).toBeUndefined();
    repository.put(first);
    expect(repository.get(first.seat)).toEqual({ ok: true, value: first });
    expect(repository.list()).toEqual([broken, last, first].map((value) => ({ ok: true, value })));
  });

  test("a damaged row keeps the mark it had", () => {
    const repository = createDeclarationRepositoryMemory();
    repository.put(declarationFor("builder-a"));
    const before = repository.marks();
    repository.damage(seatNamed("builder-a"), "extra_args is not valid JSON");
    expect(repository.marks()).toEqual(before);
  });
});
