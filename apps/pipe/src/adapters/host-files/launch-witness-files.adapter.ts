import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/*
 * Confined `node:fs` for the launch witness of `seatd-pipe --acp` (`acp/acp-launch-witness.policy.ts`): one folder of
 * the translator's own, made 0700 under a random name in the user's runtime folder, that `agy` is given as an added
 * directory. It holds the hook file `agy` reads (`.agents/hooks.json`), the shell shims put first on `agy`'s PATH
 * (`bin/`), what a call's hook announces (`calls/<conversation>.<call>`: the call's names on its first line, then its
 * command), the announcements a shim could not tell apart (`doubt/`), and what a shim records (`launches/<name>`).
 * Bun's file API takes no creation mode, and a shim must be executable. The folder goes with the translator.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const EXECUTABLE = 0o700;
const ABSENT: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
/** Where a call's announcement stands until its call ends: waiting for its launch, or put in doubt by a shim. */
const ANNOUNCEMENT_FOLDERS: readonly string[] = ["calls", "doubt"];

interface LaunchWitnessFiles {
  readonly hooksJson: string;
  readonly shims: readonly { readonly name: string; readonly script: string }[];
}

function isAbsent(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && typeof error.code === "string" && ABSENT.has(error.code)
  );
}

/** Makes `<root>/<name>` with the hook file and shims in it; its path. Throws when it cannot. */
function createLaunchWitnessDirSync(root: string, name: string, files: LaunchWitnessFiles): string {
  const dir = `${root}/${name}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  for (const folder of [".agents", "bin", ...ANNOUNCEMENT_FOLDERS, "launches"]) {
    mkdirSync(`${dir}/${folder}`, { mode: PRIVATE_FOLDER });
  }
  writeFileSync(`${dir}/.agents/hooks.json`, files.hooksJson, { mode: PRIVATE_FILE });
  for (const shim of files.shims) {
    writeFileSync(`${dir}/bin/${shim.name}`, shim.script, { mode: EXECUTABLE });
  }
  return dir;
}

/**
 * Leaves a call's names, on one line, and its command under its conversation's and its own name. The announcement
 * arrives whole by a rename, so a shim reads all of it or none.
 */
function announceLaunchSync(
  dir: string,
  call: {
    readonly conversationId: string;
    readonly callId: string;
    readonly names: readonly string[];
    readonly command: string;
  },
): void {
  const name = `${call.conversationId}.${call.callId}`;
  const pending = `${dir}/calls/.${name}.new`;
  writeFileSync(pending, `${call.names.join(" ")}\n${call.command}`, { mode: PRIVATE_FILE });
  renameSync(pending, `${dir}/calls/${name}`);
}

function entriesOf(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Takes away what was announced for a call that will launch nothing more, whichever conversation made it and whether
 * it still waits or was put in doubt. A shim's own files there start with a dot and are left to it.
 */
function forgetAnnouncementSync(dir: string, callId: string): void {
  for (const folder of ANNOUNCEMENT_FOLDERS) {
    for (const name of entriesOf(`${dir}/${folder}`)) {
      if (!name.startsWith(".") && name.endsWith(`.${callId}`)) {
        rmSync(`${dir}/${folder}/${name}`, { force: true });
      }
    }
  }
}

interface LaunchRecord {
  readonly text: string;
  /** When the shim wrote it, which is when the process it names was starting. */
  readonly atMs: number;
}

/** What a shim recorded under `name`; none when no launch was witnessed under it. */
function readLaunchRecordSync(dir: string, name: string): LaunchRecord | undefined {
  const path = `${dir}/launches/${name}`;
  try {
    return { text: readFileSync(path, "utf8"), atMs: statSync(path).mtimeMs };
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw error;
  }
}

function removeLaunchWitnessDirSync(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export type { LaunchRecord, LaunchWitnessFiles };
export {
  announceLaunchSync,
  createLaunchWitnessDirSync,
  forgetAnnouncementSync,
  readLaunchRecordSync,
  removeLaunchWitnessDirSync,
};
