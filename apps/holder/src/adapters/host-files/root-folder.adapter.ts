import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { findingOfLookFailure, type ProofFinding } from "@seatd/protocol/root-folder";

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
 * Creates the root folder and sets it to 0700 (doc 20 section 3), before the lease probes the socket path and
 * before the token is written, since both live in it and the root's 0700 is what guards the socket. Throws when
 * the folder cannot be made owner-only, so the holder never starts on a root another user can read.
 */
export function prepareRootFolder(rootDir: string): void {
  mkdirSync(rootDir, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
  const stat = lstatSync(rootDir);
  const uid = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`the root folder ${rootDir} must be an owner-owned directory, not a symlink`);
  }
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
