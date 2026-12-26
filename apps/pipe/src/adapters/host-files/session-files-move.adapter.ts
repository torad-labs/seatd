import { linkSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";

/*
 * Moves the files Claude keeps of a session to the folder of the project the session moved to. Bun has no move of its
 * own (11-bun-native-policy.md). It is done in one synchronous step, so a line appended after it finds the file in its
 * new place. A file takes its new name by link(2), which never replaces one already there, and only then loses the old.
 */

const OWNER_DIR = 0o700;

interface Move {
  readonly from: string;
  readonly to: string;
}

function isThere(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function moveSync({ from, to }: Move): void {
  if (!lstatSync(from).isDirectory()) {
    linkSync(from, to);
    unlinkSync(from);
    return;
  }
  mkdirSync(to, { mode: OWNER_DIR });
  for (const name of readdirSync(from)) {
    moveSync({ from: `${from}/${name}`, to: `${to}/${name}` });
  }
  rmdirSync(from);
}

/** Moves each file or folder that is there to `folder`; throws, having moved none, when a name there is taken. */
function moveSessionFilesSync(folder: string, moves: readonly Move[]): void {
  const found = moves.filter(({ from }) => isThere(from));
  const taken = found.find(({ to }) => isThere(to));
  if (taken !== undefined) {
    throw new Error(`${taken.to} is already there; move it away first`);
  }
  mkdirSync(folder, { recursive: true, mode: OWNER_DIR });
  for (const move of found) {
    moveSync(move);
  }
}

export { moveSessionFilesSync };
