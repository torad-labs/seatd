import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import { privateFolderRefusalSync, readPrivateRecordSync } from "./private-record.adapter.ts";
import { noteWritten, replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * Confined `node:fs` for the MCP folder of `seatd-pipe --agy` (`acp/acp-agy-registration.adapter.ts`): one folder of
 * the translator's own, made 0700 under a random name in the user's runtime folder, that `agy` is given as an added
 * directory. It holds the one file `agy` reads its MCP servers from, `.agents/mcp_config.json`, written 0600 and
 * replaced by a rename (`@seatd/host/files/private-file`) so `agy`, which reads it again as each turn starts, never
 * reads half of one. The folder goes with the translator; its `owner.json`, written before any config, says whose it
 * is, for the sweep of one whose translator was killed.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const CONFIG_FOLDER = ".agents";
const CONFIG_FILE = "mcp_config.json";
const OWNER_FILE = "owner.json";
const OWNER_BYTES = 4096;

/** What the folder is made with: whose it is, none when that is not known, and its first MCP config. */
interface AgyMcpFolderFiles {
  readonly ownerJson: string | undefined;
  readonly configJson: string;
}

/** Makes `<root>/<name>`; its path. Throws when it cannot, and leaves nothing there then. */
function createAgyMcpFolderSync(root: string, name: string, files: AgyMcpFolderFiles): string {
  const dir = `${root}/${name}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  try {
    if (files.ownerJson !== undefined) {
      replacePrivateFileSync(`${dir}/${OWNER_FILE}`, files.ownerJson);
    }
    mkdirSync(`${dir}/${CONFIG_FOLDER}`, { mode: PRIVATE_FOLDER });
    writeAgyMcpConfigSync(dir, files.configJson);
  } catch (error: unknown) {
    removeAgyMcpFolderSync(dir);
    throw error;
  }
  return dir;
}

/**
 * The folders in `root` whose names start with `prefix`, each with its owner record. Only a real folder of this user
 * that nobody else can enter is one, never a link to one, and one with no owner record is left out.
 */
function ownedAgyMcpFoldersIn(
  root: string,
  prefix: string,
): readonly { readonly dir: string; readonly ownerJson: string }[] {
  return readdirSync(root)
    .filter((name) => name.startsWith(prefix))
    .map((name) => `${root}/${name}`)
    .filter((dir) => privateFolderRefusalSync(dir) === undefined)
    .flatMap((dir) => {
      const owner = readPrivateRecordSync(`${dir}/${OWNER_FILE}`, OWNER_BYTES);
      if (owner.kind !== "record") {
        return [];
      }
      return [{ dir, ownerJson: owner.text }];
    });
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

export { createAgyMcpFolderSync, ownedAgyMcpFoldersIn, removeAgyMcpFolderSync, writeAgyMcpConfigSync };
