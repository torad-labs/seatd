import { describe, expect, test } from "bun:test";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { parseWorkLabel } from "#kernel/work-label.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { DeclarationRead, StoredDeclaration } from "./declaration.types.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

/** The declaration of a row the contract expects to read back whole. */
function whole(read: DeclarationRead | undefined): StoredDeclaration | undefined {
  if (read === undefined) {
    return undefined;
  }
  if (!read.ok) {
    throw new Error(`contract row for ${read.error.seat} is corrupt: ${read.error.reason}`);
  }
  return read.value;
}

function declarationFor(
  seatRaw: string,
  overrides: Partial<Omit<StoredDeclaration, "seat">> = {},
): StoredDeclaration {
  const seat = seatNamed(seatRaw);
  return {
    seat,
    provider: "claude",
    workDir: "/home/m/x",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

type CreateRepository = () => DeclarationRepository;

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
    repository.put(configured);
    expect(whole(repository.get(initial.seat))).toEqual(configured);
    expect(repository.list().map(whole)).toEqual([configured, neighbor]);

    const cleared = { ...initial, env: {}, updatedAt: 3000 };
    repository.put(cleared);
    expect(whole(repository.get(initial.seat))).toEqual(cleared);
    expect(repository.list().map(whole)).toEqual([cleared, neighbor]);
  });
}

function defineInsertTests(create: CreateRepository): void {
  test("create-only insertion and removal keep all three lookup views in sync", () => {
    const repository = create();
    const declaration = declarationFor("builder-a");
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
  });
}

function defineMoveTests(create: CreateRepository): void {
  test("a move stores the declaration under its new seat and leaves none under the old one", () => {
    const repository = create();
    repository.put(declarationFor("builder-a", { workDir: "/moved" }));
    const moved = declarationFor("builder-b", { workDir: "/moved", updatedAt: 2000 });

    expect(repository.move(seatNamed("builder-a"), moved)).toBe(true);

    expect(repository.has(seatNamed("builder-a"))).toBe(false);
    expect(repository.list().map(whole)).toEqual([moved]);
  });

  test("a move onto a seat that is declared already changes neither row", () => {
    const repository = create();
    const from = declarationFor("builder-a", { workDir: "/from" });
    const taken = declarationFor("builder-b", { workDir: "/taken" });
    repository.put(from);
    repository.put(taken);

    expect(repository.move(seatNamed("builder-a"), { ...from, seat: seatNamed("builder-b") })).toBe(false);

    expect(repository.list().map(whole)).toEqual([from, taken]);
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
    defineMoveTests(create);
    test("put and create-only strip the same authority from both direct and listed declarations", () => {
      const repository = create();
      const env = { ...AUTHORITY, ...ORDINARY };
      const put = declarationFor("put", { env });
      const inserted = declarationFor("inserted", { env });
      repository.put(put);
      expect(repository.insertIfAbsent(inserted)).toBe(true);
      expect(whole(repository.get(put.seat))?.env).toEqual(ORDINARY);
      expect(whole(repository.get(inserted.seat))?.env).toEqual(ORDINARY);
      expect(repository.list().map((row) => whole(row)?.env)).toEqual([ORDINARY, ORDINARY]);
    });
  });
}
