import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { rootFiles } from "@seatd/host/files/root-files";
import { findingOfLookFailure, type ProofFinding } from "@seatd/protocol/root-folder";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { isExpectedPathError } from "./path-errors.ts";

function detailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "the socket file could not be sealed";
}

const { ensureRootFolder, findLegacyProof, prepareRootFolder, sealSocketFile } = rootFiles<
  AbsolutePath,
  ProofFinding
>({
  chmodSync,
  lstatSync,
  mkdirSync,
  statSync,
  userId: () => process.getuid?.(),
  findingOfLookFailure,
  detailOf,
});

/** The path with every link in it resolved, or the path as given when it cannot be resolved, as when it is not there. */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isExpectedPathError(error)) {
      return path;
    }
    throw error;
  }
}

export { ensureRootFolder, findLegacyProof, prepareRootFolder, sealSocketFile };
