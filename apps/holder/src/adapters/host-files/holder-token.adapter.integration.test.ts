import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IdSource, TokenBytes } from "@seatd/host/id-source.port";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { writeHolderToken } from "./holder-token.adapter.ts";

/*
 * `holder.token` is what the daemon reads to reach the holder, so it is replaced whole, at 0600, and nothing found
 * at the name its sibling would take is written through or removed.
 */

const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const READABLE = 0o644;
const OWNER_FOLDER = 0o700;
/** A folder its owner may enter and write in, but not list or open, so it cannot be synced. */
const WRITE_ONLY_FOLDER = 0o300;
const SIBLING_BYTES = 16;
const TOKEN_BYTES = 32;
const TOKEN = "ef".repeat(TOKEN_BYTES);
const KNOWN_SIBLING = "cd".repeat(SIBLING_BYTES);
const knownIds: IdSource = {
  uuid: () => crypto.randomUUID(),
  token: (bytes: TokenBytes) => "cd".repeat(bytes),
};
const roots: string[] = [];

afterAll(() => {
  for (const made of roots.splice(0)) {
    rmSync(made, { recursive: true, force: true });
  }
});

function tokenFolder(): string {
  const made = realpathSync(mkdtempSync("/tmp/seatd-holder-token-"));
  roots.push(made);
  return made;
}

test("a rewrite replaces the token whole at 0600, and leaves only the token", () => {
  const dir = tokenFolder();
  const path = `${dir}/holder.token`;
  writeFileSync(path, "old-token");
  chmodSync(path, READABLE);

  expect(writeHolderToken({ path, token: TOKEN, ids: knownIds, logger: createMemoryLogger() })).toEqual({
    ok: true,
    value: undefined,
  });

  expect(readFileSync(path, "utf8")).toBe(TOKEN);
  expect(lstatSync(path).mode % PERMISSION_BITS).toBe(OWNER_ONLY);
  expect(readdirSync(dir)).toEqual(["holder.token"]);
});

test("a link at the sibling's name is neither followed nor removed, and the old token stands", () => {
  const dir = tokenFolder();
  const path = `${dir}/holder.token`;
  writeFileSync(path, "old-token");
  writeFileSync(`${dir}/decoy`, "untouched");
  symlinkSync(`${dir}/decoy`, `${path}.${KNOWN_SIBLING}.tmp`);

  const written = writeHolderToken({ path, token: TOKEN, ids: knownIds, logger: createMemoryLogger() });

  expect(written).toMatchObject({ ok: false, error: { path } });
  expect(readFileSync(path, "utf8")).toBe("old-token");
  expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
});

test("a folder that cannot be synced still gets the token, the holder goes on, and it is said once", () => {
  const dir = tokenFolder();
  const path = `${dir}/holder.token`;
  chmodSync(dir, WRITE_ONLY_FOLDER);
  const logger = createMemoryLogger();

  const written = writeHolderToken({ path, token: TOKEN, ids: knownIds, logger });
  chmodSync(dir, OWNER_FOLDER);

  expect(written).toEqual({ ok: true, value: undefined });
  expect(readFileSync(path, "utf8")).toBe(TOKEN);
  expect(readdirSync(dir)).toEqual(["holder.token"]);
  expect(logger.lines().map((line) => [line.level, line.message])).toEqual([
    ["warn", "the holder token is written, but its folder could not be synced"],
  ]);
});
