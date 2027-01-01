import { mkdirSync } from "node:fs";
import {
  type PrivateFileFailure,
  type PrivateFileWritten,
  writePrivateFile,
} from "@seatd/host/files/private-file";
import type { Result } from "@seatd/host/result";
import { removeLaunchWitnessDirSync } from "./launch-witness-files.adapter.ts";
import { noteWritten } from "./replace-file.adapter.ts";

/*
 * What a launch witness folder holds whole, written through the one whole-file write every app uses
 * (`@seatd/host/files/private-file`): the hook and its shims, when the folder is made.
 * Nothing is written through a link found at its name, and a reader sees a record whole or not at all. The records the
 * hook appends are `launch-witness-files.adapter.ts`'s.
 */
const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const encoder = new TextEncoder();

interface LaunchWitnessFiles {
  readonly hooksJson: string;
  readonly shims: readonly { readonly name: string; readonly script: string }[];
}

/** Throws what a whole-file write of `path` failed with, so nothing is allowed on a file that is not there. */
function mustStand(path: string, written: Result<PrivateFileWritten, PrivateFileFailure>): void {
  if (!written.ok) {
    throw written.error.cause;
  }
  noteWritten(path, written.value);
}

function createLaunchWitnessDirSync(root: string, name: string, files: LaunchWitnessFiles): string {
  const dir = `${root}/${name}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  try {
    for (const folder of [".agents", "bin", "names", "launches"]) {
      mkdirSync(`${dir}/${folder}`, { mode: PRIVATE_FOLDER });
    }
    const hooks = `${dir}/.agents/hooks.json`;
    const hooksJson = encoder.encode(files.hooksJson);
    mustStand(hooks, writePrivateFile(hooks, hooksJson, { mode: PRIVATE_FILE, unique: crypto.randomUUID() }));
    for (const shim of files.shims) {
      const at = `${dir}/bin/${shim.name}`;
      const script = encoder.encode(shim.script);
      mustStand(at, writePrivateFile(at, script, { mode: PRIVATE_FOLDER, unique: crypto.randomUUID() }));
    }
  } catch (error: unknown) {
    removeLaunchWitnessDirSync(dir);
    throw error;
  }
  return dir;
}

export { createLaunchWitnessDirSync };
