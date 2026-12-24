import { mkdirSync, rmSync } from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import { noteWritten } from "./replace-file.adapter.ts";

/*
 * Confined `node:fs` for the MCP folder of `seatd-pipe --agy` (`acp/acp-agy-registration.adapter.ts`): one folder of
 * the translator's own, made 0700 under a random name in the user's runtime folder, that `agy` is given as an added
 * directory. It holds the one file `agy` reads its MCP servers from, `.agents/mcp_config.json`, written 0600 and
 * replaced by a rename (`@seatd/host/files/private-file`) so `agy`, which reads it again as each turn starts, never
 * reads half of one. The folder goes with the translator.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const CONFIG_FOLDER = ".agents";
const CONFIG_FILE = "mcp_config.json";

/** Makes `<root>/<name>` with an empty `.agents` in it; its path. Throws when it cannot. */
function createAgyMcpFolderSync(root: string, name: string): string {
  const dir = `${root}/${name}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  mkdirSync(`${dir}/${CONFIG_FOLDER}`, { mode: PRIVATE_FOLDER });
  return dir;
}

/** Replaces the folder's MCP config with `json`, whole. */
function writeAgyMcpConfigSync(dir: string, json: string): void {
  const path = `${dir}/${CONFIG_FOLDER}/${CONFIG_FILE}`;
  const replaced = replacePrivateFile(path, new TextEncoder().encode(json), {
    mode: PRIVATE_FILE,
    unique: crypto.randomUUID(),
  });
  if (!replaced.ok) {
    throw replaced.error.cause;
  }
  noteWritten(path, replaced.value);
}

function removeAgyMcpFolderSync(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export { createAgyMcpFolderSync, removeAgyMcpFolderSync, writeAgyMcpConfigSync };
