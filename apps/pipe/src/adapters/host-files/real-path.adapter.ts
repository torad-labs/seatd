import { promises, readlinkSync } from "node:fs";
import { hasErrorCode } from "@seatd/protocol/thrown-error";

/*
 * The real path of a file, every symlink resolved. Bun has no `realpath` of its own (CONTRIBUTING.md); the
 * bridge needs it to keep an import a project's memory file makes inside the session's folder, whatever links lead
 * out of it.
 */

const UNRESOLVABLE_PATH_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EACCES",
  "EPERM",
  "ENAMETOOLONG",
]);

function isUnresolvablePathError(error: unknown): boolean {
  return hasErrorCode(error, UNRESOLVABLE_PATH_CODES);
}

const NOT_PERMITTED: ReadonlySet<string> = new Set(["EACCES", "EPERM"]);
const FOLDER_NAMES: ReadonlySet<string> = new Set(["", ".", ".."]);

/** The path resolved through its folder: a link by where it leads, anything else by its name in the real folder. */
async function throughFolder(path: string): Promise<string | undefined> {
  const at = path.lastIndexOf("/");
  const name = path.slice(at + 1);
  const folder = await realPathOf(path.slice(0, at) || "/");
  // `..` names another folder, so its own name is no real path.
  if (folder === undefined || FOLDER_NAMES.has(name)) {
    return undefined;
  }
  let entry = `${folder}/${name}`;
  if (folder === "/") {
    entry = `/${name}`;
  }
  if (!(await promises.lstat(entry)).isSymbolicLink()) {
    return entry;
  }
  const target = readlinkSync(entry);
  if (target.startsWith("/")) {
    return await realPathOf(target);
  }
  return await realPathOf(`${folder}/${target}`);
}

/** macOS resolves a path by opening it, so it refuses one that may not be read, where Linux does not. */
async function resolvedPathOf(path: string): Promise<string | undefined> {
  try {
    return await promises.realpath(path);
  } catch (error: unknown) {
    if (hasErrorCode(error, NOT_PERMITTED)) {
      return await throughFolder(path);
    }
    throw error;
  }
}

/** The path with every symlink resolved; `undefined` when it does not exist or cannot be resolved. */
async function realPathOf(path: string): Promise<string | undefined> {
  try {
    return await resolvedPathOf(path);
  } catch (error: unknown) {
    if (isUnresolvablePathError(error)) {
      return undefined;
    }
    throw error;
  }
}

export { isUnresolvablePathError, realPathOf };
