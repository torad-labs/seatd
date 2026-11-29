/**
 * The folders an e2e test makes under /tmp and removes after it, made and removed by the system's own `mkdir`
 * and `rm`, as the other e2e helpers do: Node's file modules belong to the three host-file adapters alone
 * (11-bun-native-policy.md).
 */

async function ran(argv: readonly string[]): Promise<void> {
  const code = await Bun.spawn([...argv], { stdout: "ignore", stderr: "inherit" }).exited;
  if (code !== 0) {
    throw new Error(`${argv.join(" ")} exited ${code}`);
  }
}

/** Makes each folder, with any folder above it that is missing. A mode given is set on each folder named. */
export async function makeFolders(paths: readonly string[], mode?: string): Promise<void> {
  const modeFlags: string[] = [];
  if (mode !== undefined) {
    modeFlags.push("-m", mode);
  }
  await ran(["mkdir", "-p", ...modeFlags, "--", ...paths]);
}

/** A new, empty folder under /tmp whose name starts with `prefix`. */
export async function newScratchFolder(prefix: string): Promise<string> {
  const dir = `/tmp/${prefix}${crypto.randomUUID()}`;
  await makeFolders([dir]);
  return dir;
}

/** Removes a folder and everything in it. One that is not there is no error. */
export async function removeFolder(dir: string): Promise<void> {
  await ran(["rm", "-rf", "--", dir]);
}
