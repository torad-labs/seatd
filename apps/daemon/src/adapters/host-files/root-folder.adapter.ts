import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { findingOfLookFailure, type ProofFinding } from "@seatd/protocol/root-folder";
import type { AbsolutePath } from "#kernel/absolute-path.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;

/** The system's code on a failed look, when it gave one. */
function codeOf(lookError: unknown): string | undefined {
  if (typeof lookError !== "object" || lookError === null || !("code" in lookError)) {
    return undefined;
  }
  if (typeof lookError.code === "string") {
    return lookError.code;
  }
  return undefined;
}

function reasonOf(lookError: unknown): string {
  if (lookError instanceof Error) {
    return lookError.message;
  }
  return String(lookError);
}

/**
 * Creates the daemon's root folder, 0700 from the start, when it is not there, and throws unless it is a directory
 * this user owns and not a link. A folder that is already there keeps its mode: the daemon takes the root's lease
 * before it changes anything in it, so a start refused on a root another program holds leaves that folder as it was
 * (#157). `prepareRootFolder` tightens it once the lease is held.
 */
export function ensureRootFolder(rootDir: AbsolutePath): void {
  mkdirSync(rootDir, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
  const stat = lstatSync(rootDir);
  const uid = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`the root folder ${rootDir} must be an owner-owned directory, not a symlink`);
  }
}

/**
 * Creates the daemon's root folder and sets it to 0700, before the socket binds and before the
 * database opens: both live in it, and the host token beside them. The legacy tightens the root
 * only after binding (13-decisions-and-open-questions.md records that order as a defect). Throws
 * when the folder cannot be made owner-only, so the daemon never starts on a root another user
 * can read.
 */
export function prepareRootFolder(rootDir: AbsolutePath): void {
  ensureRootFolder(rootDir);
  chmodSync(rootDir, OWNER_ONLY_DIRECTORY_MODE);
}

/**
 * Whether the legacy root's host token is there (docs/cli-reference.md section 3.2), looked at synchronously
 * because the config is loaded before anything is built. `statSync` follows a link, so a linked
 * token proves the root as a file does.
 */
export function findLegacyProof(path: string): ProofFinding {
  try {
    if (statSync(path).isFile()) {
      return { kind: "file" };
    }
    return { kind: "none" };
  } catch (lookError) {
    return findingOfLookFailure(codeOf(lookError), reasonOf(lookError));
  }
}

/** The path with every link in it resolved, or the path as given when it cannot be resolved, as when it is not there. */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = codeOf(error);
    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "EACCES" ||
      code === "EPERM" ||
      code === "ELOOP" ||
      code === "ENAMETOOLONG"
    ) {
      return path;
    }
    throw error;
  }
}
