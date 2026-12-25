import { ofThisPlatform } from "./_platform-tests.ts";

/*
 * A real folder whose whole path is longer than the kernel says in one answer. No call takes such a path, so it is made
 * in two halves, each short enough to name: a process starts in the first, which is then moved below the second. The
 * process stays where it is, and the kernel can no longer say where that is.
 */

/** The longest path the kernel answers with: PATH_MAX on Linux, and MAXPATHLEN on macOS. */
const PATH_BYTES: number = ofThisPlatform({ linux: 4096, darwin: 1024 });
const NAME_BYTES = 200;

interface LongPath {
  /** The first half, for a program to start in, or from, while it can still be named. */
  readonly folder: string;
  /** Moves the first half below the second. */
  lengthen(): void;
  remove(): void;
}

function step(...command: readonly string[]): void {
  const { success, stderr } = Bun.spawnSync([...command], { stdout: "ignore", stderr: "pipe" });
  if (!success) {
    throw new Error(`${command[0]} failed: ${stderr.toString()}`);
  }
}

function longPath(): LongPath {
  const base = `/tmp/seatd-long-path-${crypto.randomUUID()}`;
  const names = Math.ceil(PATH_BYTES / 2 / NAME_BYTES);
  const half = `/${"x".repeat(NAME_BYTES)}`.repeat(names);
  const folder = `${base}/first${half}`;
  const second = `${base}/second${half}`;
  step("mkdir", "-p", "--", folder, second);
  return {
    folder,
    lengthen: (): void => step("mv", "--", `${base}/first`, `${second}/first`),
    remove: (): void => step("rm", "-rf", "--", base),
  };
}

export { longPath };
