import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

/* A folder a private record may be in, and what may stand at a record's name. */

const PRIVATE_FILE = 0o600;
const PRIVATE_FOLDER = 0o700;

/** A new private folder, added to `made`, which its test file removes once its tests are done. */
function scratchIn(made: string[]): string {
  const dir = `/tmp/seatd-private-record-test-${crypto.randomUUID()}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  made.push(dir);
  return dir;
}

function removeAll(made: readonly string[]): void {
  for (const dir of made) {
    rmSync(dir, { recursive: true, force: true });
  }
}

function record(path: string, text: string, mode: number = PRIVATE_FILE): void {
  writeFileSync(path, text, { mode });
  // The mode asked for, whatever the process's mask would have left.
  chmodSync(path, mode);
}

function pipeAt(path: string): void {
  const made = Bun.spawnSync(["mkfifo", "-m", "600", path], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) {
    throw new Error(`mkfifo ${path}: ${made.stderr.toString().trim()}`);
  }
}

export { PRIVATE_FILE, PRIVATE_FOLDER, pipeAt, record, removeAll, scratchIn };
