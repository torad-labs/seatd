import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { parseWorkLabel } from "#kernel/work-label.ts";
import { type CreateRepository, declarationFor, whole } from "./_declaration-contract-fixtures.ts";
import { defineMarkTests } from "./declaration-marks.repository.contract.ts";

function defineStoredRowTests(create: CreateRepository): void {
  test("replacing a declaration updates every field in place and clears stale launch settings", () => {
    const repository = create();
    const group = parseSeatGroup("space-sessions");
    const work = parseWorkLabel("feature/staged-checks");
    if (!(group.ok && work.ok)) {
      throw new Error("invalid placement in the declaration contract");
    }
    const initial = declarationFor("builder-b");
    const neighbor = declarationFor("builder-a");
    const configured = declarationFor("builder-b", {
      provider: "local",
      workDir: "/home/m/local-work",
      model: "model-x",
      effort: "low",
      extraArgs: ["--flag", "two words", "--flag", "line\nbreak"],
      harnessSessionId: "sess-1",
      endpoint: "unix:/run/model.sock",
      group: group.value,
      work: work.value,
      env: Object.fromEntries([
        ["PATH", "/home/u/.local/bin:/usr/bin"],
        ["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"],
        ["PYTHONPATH", "/work/lib"],
      ]),
      updatedAt: 2000,
    });
    repository.put(initial);
    repository.put(neighbor);
    expect(repository.list().map(whole)).toEqual([initial, neighbor]);
    for (const [label, row] of [
      ["every setting", configured],
      ["no environment or group", { ...configured, env: {}, group: undefined }],
      ["no work", { ...configured, work: undefined }],
      ["an HTTP endpoint", { ...configured, endpoint: "http://127.0.0.1:8080/v1" }],
      ["no endpoint", { ...configured, endpoint: undefined }],
      ["no setting", { ...initial, env: {}, updatedAt: 3000 }],
      ["the first row again", initial],
    ] as const) {
      repository.put(row);
      expect(whole(repository.get(initial.seat)), label).toEqual(row);
      expect(repository.list().map(whole), label).toEqual([row, neighbor]);
    }
  });
}

function defineInsertTests(create: CreateRepository): void {
  test("create-only insertion, removal and moves keep all three lookup views in sync", () => {
    const repository = create();
    const declaration = declarationFor("builder-a", { workDir: "/from" });
    const { seat } = declaration;
    expect(repository.list()).toEqual([]);
    expect(repository.get(seat)).toBeUndefined();
    expect(repository.has(seat)).toBe(false);
    expect(repository.insertIfAbsent(declaration)).toBe(true);
    expect(repository.insertIfAbsent({ ...declaration, provider: "other" })).toBe(false);
    expect(repository.has(seat)).toBe(true);
    expect(whole(repository.get(seat))).toEqual(declaration);
    expect(repository.list().map(whole)).toEqual([declaration]);
    expect(repository.remove(seatNamed("builder-z"))).toBe(false);
    expect(repository.remove(seat)).toBe(true);
    expect(repository.remove(seat)).toBe(false);
    expect(repository.get(seat)).toBeUndefined();
    expect(repository.has(seat)).toBe(false);
    expect(repository.list()).toEqual([]);
    expect(repository.insertIfAbsent(declaration)).toBe(true);

    // A move onto a declared seat changes neither row; onto a free one, it leaves none under the old name.
    const taken = declarationFor("builder-b", { workDir: "/taken" });
    const moved = declarationFor("builder-b", { workDir: "/from", updatedAt: 2000 });
    repository.put(taken);
    expect(repository.move(seat, moved)).toBe(false);
    expect(repository.list().map(whole)).toEqual([declaration, taken]);
    expect(repository.remove(taken.seat)).toBe(true);
    expect(repository.move(seat, moved)).toBe(true);
    expect(repository.has(seat)).toBe(false);
    expect(repository.get(seat)).toBeUndefined();
    expect(repository.list().map(whole)).toEqual([moved]);
    expect(repository.remove(moved.seat)).toBe(true);
    expect(repository.list()).toEqual([]);
  });
}

/** A token is 32 random bytes as hex. */
const TOKEN_HEX_LENGTH = 64;
const CALLER_TOKEN = "c".repeat(TOKEN_HEX_LENGTH);

/** What a caller run inside a seat has, past its own variables: seatd's authority, which no row may hold. */
const AUTHORITY = Object.fromEntries([
  ["SEATD_SEAT_TOKEN", CALLER_TOKEN],
  ["TORAD_SEAT_TOKEN", CALLER_TOKEN],
  ["TORAD_ATTACH_TOKEN", CALLER_TOKEN],
  ["TORAD_SEATD_MAX_SEATS", "1"],
  ["CLAUDE_CODE_MESSAGING_TOKEN", CALLER_TOKEN],
  ["TORAD_ATTACH_TOKEN=x", CALLER_TOKEN],
  ["", CALLER_TOKEN],
]);
const ORDINARY = Object.fromEntries([
  ["FOO", "bar"],
  ["TORAD_RUN", "1"],
]);

/** The behavior every `DeclarationRepository` adapter must show. */
export function runDeclarationRepositoryContract(name: string, create: CreateRepository): void {
  describe(`${name} satisfies the declaration repository contract`, () => {
    defineStoredRowTests(create);
    defineInsertTests(create);
    defineMarkTests(create);
    test("put and create-only strip the same authority from both direct and listed declarations", () => {
      const repository = create();
      const env = { ...AUTHORITY, ...ORDINARY };
      const put = declarationFor("put", { env });
      const inserted = declarationFor("inserted", { env });
      repository.put(put);
      expect(repository.insertIfAbsent(inserted)).toBe(true);
      expect(whole(repository.get(put.seat))).toEqual({ ...put, env: ORDINARY });
      expect(whole(repository.get(inserted.seat))).toEqual({ ...inserted, env: ORDINARY });
      expect(repository.list().map((row) => whole(row)?.env)).toEqual([ORDINARY, ORDINARY]);
      repository.put({ ...inserted, env: { ...env, lang: "C" } });
      expect(whole(repository.get(inserted.seat))?.env).toEqual({ ...ORDINARY, lang: "C" });
    });
  });
}
