import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import {
  createAgyMcpFolderSync,
  removeAgyMcpFolderSync,
  writeAgyMcpConfigSync,
} from "./agy-mcp-folder-files.adapter.ts";

/*
 * `agy` reads `.agents/mcp_config.json` again as each turn starts, so each write of it replaces the file whole, at
 * 0600, and nothing found beside it (a write that stopped part way, or a link someone placed there) is written
 * through or carried into its place.
 */

const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const READABLE = 0o644;
const CONFIG = '{"mcpServers":{"seatd":{"command":"seatd-pipe"}}}';
const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) {
    removeAgyMcpFolderSync(root);
  }
});

function configFolder(): { readonly dir: string; readonly path: string } {
  const root = realpathSync("/tmp");
  const dir = createAgyMcpFolderSync(root, `seatd-agy-mcp-test-${crypto.randomUUID()}`);
  roots.push(dir);
  return { dir, path: `${dir}/.agents/mcp_config.json` };
}

test("a link at the name an earlier write used is not written through, and does not become the config", () => {
  const { dir, path } = configFolder();
  writeFileSync(`${dir}/decoy`, "untouched");
  symlinkSync(`${dir}/decoy`, `${path}.new`);

  writeAgyMcpConfigSync(dir, CONFIG);

  expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
  expect(lstatSync(path).isFile()).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(CONFIG);
});

test("a write that stopped part way leaves its mode to nothing: the config is 0600", () => {
  const { dir, path } = configFolder();
  writeFileSync(`${path}.new`, "{", { mode: READABLE });
  chmodSync(`${path}.new`, READABLE);

  writeAgyMcpConfigSync(dir, CONFIG);

  expect(lstatSync(path).mode % PERMISSION_BITS).toBe(OWNER_ONLY);
  expect(readFileSync(path, "utf8")).toBe(CONFIG);
});
