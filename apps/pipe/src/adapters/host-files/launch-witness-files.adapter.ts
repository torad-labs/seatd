import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/*
 * Confined `node:fs` for the launch witness of `seatd-pipe --acp` (`acp/acp-launch-witness.policy.ts`): one folder of
 * the translator's own, made 0700 under a random name in the user's runtime folder, that `agy` is given as an added
 * directory. It holds the hook file `agy` reads (`.agents/hooks.json`), the shell shims put first on `agy`'s PATH
 * (`bin/`), what a call's hook announces (`calls/<conversation>.<call>.id` and `.cmd`) and what a shim records
 * (`launches/<name>`). Bun's file API takes no creation mode, and a shim must be executable. The folder goes with
 * the translator.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const EXECUTABLE = 0o700;
const ABSENT: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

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
  for (const folder of [".agents", "bin", "calls", "launches"]) {
    mkdirSync(`${dir}/${folder}`, { mode: PRIVATE_FOLDER });
  }
  writeFileSync(`${dir}/.agents/hooks.json`, files.hooksJson, { mode: PRIVATE_FILE });
  for (const shim of files.shims) {
    writeFileSync(`${dir}/bin/${shim.name}`, shim.script, { mode: EXECUTABLE });
  }
  return dir;
}

/**
 * Leaves a call's command and then its names, one a line, under its conversation's and its own name. The names
 * arrive whole by a rename, after the command they stand for.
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
  const base = `${dir}/calls/${call.conversationId}.${call.callId}`;
  writeFileSync(`${base}.cmd`, call.command, { mode: PRIVATE_FILE });
  writeFileSync(`${base}.id.new`, `${call.names.join("\n")}\n`, { mode: PRIVATE_FILE });
  renameSync(`${base}.id.new`, `${base}.id`);
}

/** Takes away what was announced for a call that will launch nothing more, whichever conversation made it. */
function forgetAnnouncementSync(dir: string, callId: string): void {
  let names: readonly string[] = [];
  try {
    names = readdirSync(`${dir}/calls`);
  } catch (error: unknown) {
    if (!isAbsent(error)) {
      throw error;
    }
  }
  for (const name of names) {
    if (name.endsWith(`.${callId}.id`) || name.endsWith(`.${callId}.cmd`)) {
      rmSync(`${dir}/calls/${name}`, { force: true });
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
