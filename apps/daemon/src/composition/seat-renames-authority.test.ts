import { describe, expect, test } from "bun:test";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createSeatWorld } from "./_seat-world.ts";
import { createSeatRenames } from "./seat-renames.ts";

/** A token is 32 random bytes as hex. */
const TOKEN_HEX_LENGTH = 64;
const CALLER_TOKEN = "c".repeat(TOKEN_HEX_LENGTH);
const NOW_MS = 2000;
const ORDINARY: Readonly<Record<string, string>> = Object.fromEntries([["FOO", "bar"]]);

/** A declared seat that is not running, as a daemon from before the fix stored it: its caller's tokens kept. */
const EARLIER_ROW: StoredDeclaration = {
  seat: seatNamed("idle"),
  provider: "claude",
  workDir: "/work",
  model: undefined,
  effort: "high",
  extraArgs: [],
  env: Object.fromEntries([
    ...Object.entries(ORDINARY),
    ["SEATD_SEAT_TOKEN", CALLER_TOKEN],
    ["TORAD_ATTACH_TOKEN", CALLER_TOKEN],
  ]),
  harnessSessionId: undefined,
  endpoint: undefined,
  declaredAt: 1000,
  updatedAt: 1000,
};

describe("renaming a declared seat whose row an earlier daemon stored with its caller's authority", () => {
  test("stores the row under its new name without the authority", async () => {
    const world = createSeatWorld();
    const declarations = createDeclarationRepositoryMemory();
    declarations.putAsWritten(EARLIER_ROW);
    const renames = createSeatRenames({
      renamed: (): void => undefined,
      seats: world.seats,
      declarations,
      workspaces: createWorkspaceRepositoryMemory(),
      logger: world.logger,
      now: () => NOW_MS,
    });

    const renamed = await renames.rename(seatNamed("idle"), { to: seatNamed("idle-two"), cause: "caller" });

    expect(renamed.ok).toBe(true);
    expect(declarations.has(seatNamed("idle"))).toBe(false);
    const read = declarations.get(seatNamed("idle-two"));
    expect(read?.ok === true && read.value.env).toEqual(ORDINARY);
  });
});
