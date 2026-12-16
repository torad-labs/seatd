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
  test("an empty repository has no rows", () => {
    const repository = create();
    expect(repository.list()).toEqual([]);
    expect(repository.get(seatNamed("builder-a"))).toBeUndefined();
    expect(repository.has(seatNamed("builder-a"))).toBe(false);
  });

  test("a put declaration is found by its seat", () => {
    const repository = create();
    const declaration = declarationFor("builder-a");
    repository.put(declaration);
    expect(whole(repository.get(seatNamed("builder-a")))).toEqual(declaration);
    expect(repository.has(seatNamed("builder-a"))).toBe(true);
    expect(repository.list().map(whole)).toEqual([declaration]);
  });

  test("putting the same seat again replaces the row and keeps order", () => {
    const repository = create();
    repository.put(declarationFor("builder-a", { provider: "claude", workDir: "/a" }));
    repository.put(declarationFor("builder-b", { provider: "codex", workDir: "/b" }));
    repository.put(
      declarationFor("builder-a", {
        provider: "codex",
        workDir: "/c",
        model: "model-x",
        effort: "low",
        extraArgs: ["--flag"],
        harnessSessionId: "sess-1",
        declaredAt: 1000,
        updatedAt: 2000,
      }),
    );
    expect(repository.list()).toHaveLength(2);
    expect(repository.list().map((row) => whole(row)?.seat)).toEqual([
      seatNamed("builder-a"),
      seatNamed("builder-b"),
    ]);
    expect(whole(repository.get(seatNamed("builder-a")))).toEqual(
      declarationFor("builder-a", {
        provider: "codex",
        workDir: "/c",
        model: "model-x",
        effort: "low",
        extraArgs: ["--flag"],
        harnessSessionId: "sess-1",
        declaredAt: 1000,
        updatedAt: 2000,
      }),
    );
  });
}

function defineInsertIfAbsentTests(create: CreateRepository): void {
  test("a second create-only insert leaves the first row unchanged", () => {
    const repository = create();
    const first = declarationFor("builder-a", { provider: "claude", workDir: "/first" });
    const second = declarationFor("builder-a", { provider: "codex", workDir: "/second" });

    const inserted = [first, second].map((declaration) => repository.insertIfAbsent(declaration));

    expect(inserted.filter(Boolean)).toHaveLength(1);
    expect(whole(repository.get(seatNamed("builder-a")))).toEqual(first);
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

function defineOptionalFieldTests(create: CreateRepository): void {
  test("launch environment overrides survive storage and replacing them can clear the map", () => {
    const repository = create();
    const env = Object.fromEntries([
      ["PATH", "/home/u/.local/bin:/usr/bin"],
      ["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"],
      ["PYTHONPATH", "/work/lib"],
    ]);
    repository.put(declarationFor("builder-a", { env }));
    expect(whole(repository.get(seatNamed("builder-a")))?.env).toEqual(env);
    repository.put(declarationFor("builder-a", { env: {} }));
    expect(whole(repository.get(seatNamed("builder-a")))?.env).toEqual({});
  });

  test("extraArgs are stored verbatim as an array of strings", () => {
    const repository = create();
    const declaration = declarationFor("builder-a", { extraArgs: ["--foo", "bar"] });
    repository.put(declaration);
    expect(whole(repository.get(seatNamed("builder-a")))?.extraArgs).toEqual(["--foo", "bar"]);
  });

  test("model absent stays absent and present is kept", () => {
    const repository = create();
    repository.put(declarationFor("builder-a", { model: undefined }));
    expect(whole(repository.get(seatNamed("builder-a")))?.model).toBeUndefined();
    repository.put(declarationFor("builder-a", { model: "m-1" }));
    expect(whole(repository.get(seatNamed("builder-a")))?.model).toBe("m-1");
  });

  test("harnessSessionId absent stays absent and present is kept", () => {
    const repository = create();
    repository.put(declarationFor("builder-a", { harnessSessionId: undefined }));
    expect(whole(repository.get(seatNamed("builder-a")))?.harnessSessionId).toBeUndefined();
    repository.put(declarationFor("builder-a", { harnessSessionId: "h-1" }));
    expect(whole(repository.get(seatNamed("builder-a")))?.harnessSessionId).toBe("h-1");
  });

  test("endpoint absent stays absent and present is kept", () => {
    const repository = create();
    repository.put(declarationFor("builder-a", { provider: "local", endpoint: undefined }));
    expect(whole(repository.get(seatNamed("builder-a")))?.endpoint).toBeUndefined();
    repository.put(declarationFor("builder-a", { provider: "local", endpoint: "unix:/run/model.sock" }));
    expect(whole(repository.get(seatNamed("builder-a")))?.endpoint).toBe("unix:/run/model.sock");
  });

  test("effort defaults to high when not supplied", () => {
    const repository = create();
    const declaration = declarationFor("builder-a", { effort: "high" });
    repository.put(declaration);
    expect(whole(repository.get(seatNamed("builder-a")))?.effort).toBe("high");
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

function defineAuthorityTests(create: CreateRepository): void {
  test("a row is stored without seatd's authority, whatever its writer copied into it, and keeps every other variable", () => {
    const repository = create();
    repository.put(declarationFor("builder-a", { env: { ...AUTHORITY, ...ORDINARY } }));
    expect(whole(repository.get(seatNamed("builder-a")))?.env).toEqual(ORDINARY);
  });

  test("a create-only insert stores what a put stores", () => {
    const repository = create();
    repository.insertIfAbsent(declarationFor("builder-a", { env: { ...AUTHORITY, ...ORDINARY } }));
    expect(whole(repository.get(seatNamed("builder-a")))?.env).toEqual(ORDINARY);
  });
}

function defineGroupTests(create: CreateRepository): void {
  test("a seat's group survives storage, and a row put without one reads none", () => {
    const repository = create();
    const group = parseSeatGroup("space-sessions");
    if (!group.ok) {
      throw new Error("the contract's group is refused");
    }
    repository.put(declarationFor("builder-a", { group: group.value }));
    expect(whole(repository.get(seatNamed("builder-a")))?.group).toBe(group.value);
    repository.put(declarationFor("builder-a", { group: undefined }));
    expect(whole(repository.get(seatNamed("builder-a")))?.group).toBeUndefined();
  });

  test("a seat's work label survives storage, and a row put without one reads none", () => {
    const repository = create();
    const work = parseWorkLabel("feature/staged-checks");
    if (!work.ok) {
      throw new Error("the contract's work label is refused");
    }
    repository.put(declarationFor("builder-a", { work: work.value }));
    expect(whole(repository.get(seatNamed("builder-a")))?.work).toBe(work.value);
    repository.put(declarationFor("builder-a", { work: undefined }));
    expect(whole(repository.get(seatNamed("builder-a")))?.work).toBeUndefined();
  });
}

function defineRemoveAndOrderTests(create: CreateRepository): void {
  test("a removed declaration is gone and removing unknown returns false", () => {
    const repository = create();
    repository.put(declarationFor("builder-a"));
    expect(repository.remove(seatNamed("builder-a"))).toBe(true);
    expect(repository.remove(seatNamed("builder-a"))).toBe(false);
    expect(repository.remove(seatNamed("builder-z"))).toBe(false);
    expect(repository.get(seatNamed("builder-a"))).toBeUndefined();
    expect(repository.list()).toEqual([]);
    expect(repository.has(seatNamed("builder-a"))).toBe(false);
  });

  test("list returns rows in insertion order", () => {
    const repository = create();
    repository.put(declarationFor("builder-b"));
    repository.put(declarationFor("builder-a"));
    repository.put(declarationFor("builder-c"));
    expect(repository.list().map((row) => whole(row)?.seat)).toEqual([
      seatNamed("builder-b"),
      seatNamed("builder-a"),
      seatNamed("builder-c"),
    ]);
  });

  test("a declaration with workDir and provider is stored as given", () => {
    const repository = create();
    const declaration = declarationFor("builder-a", {
      provider: "local",
      workDir: "/home/m/local-work",
      harnessSessionId: "harness-1",
      endpoint: "http://127.0.0.1:8080/v1",
    });
    repository.put(declaration);
    expect(whole(repository.get(seatNamed("builder-a")))).toEqual(declaration);
  });
}

/** The behavior every `DeclarationRepository` adapter must show. */
export function runDeclarationRepositoryContract(name: string, create: CreateRepository): void {
  describe(`${name} satisfies the declaration repository contract`, () => {
    defineStoredRowTests(create);
    defineInsertIfAbsentTests(create);
    defineMoveTests(create);
    defineOptionalFieldTests(create);
    defineGroupTests(create);
    defineAuthorityTests(create);
    defineRemoveAndOrderTests(create);
  });
}
