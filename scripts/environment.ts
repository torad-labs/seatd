// The environment a script gives a process it starts, and the folder its temporary files go in.

/** An environment a process is given, as Bun.env is. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The folder temporary files go in, whatever TMPDIR says: /tmp is on the NVMe disk, where a TMPDIR may name a folder
 * in memory (Oct 17, 2026: temporary files go on the NVMe disk).
 */
export const TEMP_FOLDER = "/tmp";

/** `env` with one variable set. Environment names are the shell's, so they are entries rather than object keys. */
export function withVariable(
  env: Environment,
  [name, value]: readonly [string, string],
): Record<string, string | undefined> {
  return Object.fromEntries([...Object.entries(env), [name, value]]);
}

/** `env` with `folder` first on its PATH, so a program there is the one a process it is given to finds by name. */
export function withFolderFirstOnPath(env: Environment, folder: string): Record<string, string | undefined> {
  const folders = [folder, env.PATH].filter((entry) => entry !== undefined && entry !== "");
  return withVariable(env, ["PATH", folders.join(":")]);
}
