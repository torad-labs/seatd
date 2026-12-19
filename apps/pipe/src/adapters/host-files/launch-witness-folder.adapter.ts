import { existsSync, mkdirSync } from "node:fs";
import {
  type PrivateFileFailure,
  type PrivateFileWritten,
  replacePrivateFile,
  writePrivateFile,
} from "@seatd/host/files/private-file";
import type { Result } from "@seatd/host/result";
import { type AnnouncedCall, removeLaunchWitnessDirSync } from "./launch-witness-files.adapter.ts";
import { noteWritten, replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * What a launch witness folder holds whole, written through the one whole-file write every app uses
 * (`@seatd/host/files/private-file`): the hook, its shims and the folder's owner record when the folder is made, and
 * what an older translator's still-running shim reads of a launch. Nothing is written through a link found at its
 * name, and a reader sees a record whole or not at all. The records the hook appends are
 * `launch-witness-files.adapter.ts`'s.
 */
const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const encoder = new TextEncoder();

interface LaunchWitnessFiles {
  readonly hooksJson: string;
  readonly shims: readonly { readonly name: string; readonly script: string }[];
  /**
   * Executable wrapper placed at `<dir>/.agents/self` when the live translator's `/proc/<pid>/exe` needs a start-time
   * guard and an on-disk fallback for deferred hooks and shims that outlive the translator.
   */
  readonly selfRunner?: string | undefined;
  /**
   * What the folder is of (`acp-carried-launches.policy.ts`), in place before the hook can run; none for a folder
   * that is removed whole with its connection.
   */
  readonly ownerJson?: string | undefined;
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
    for (const folder of [".agents", "bin", "names", "launches", "unsignalled", "rows"]) {
      mkdirSync(`${dir}/${folder}`, { mode: PRIVATE_FOLDER });
    }
    if (files.ownerJson !== undefined) {
      // Whole or absent: a folder whose maker died here has no owner record, and is nobody's to take.
      replacePrivateFileSync(`${dir}/owner.json`, files.ownerJson);
    }
    if (files.selfRunner !== undefined) {
      const runner = `${dir}/.agents/self`;
      const script = encoder.encode(files.selfRunner);
      mustStand(
        runner,
        writePrivateFile(runner, script, { mode: PRIVATE_FOLDER, unique: crypto.randomUUID() }),
      );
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

/**
 * Publish the record before allowing the command; a reader never sees a partially written descriptor. `isHidden`
 * keeps the record's temporary name out of a folder an older shim lists by name.
 */
function publish(path: string, contents: string, isHidden: boolean): void {
  const replace = { mode: PRIVATE_FILE, unique: crypto.randomUUID(), isHidden };
  mustStand(path, replacePrivateFile(path, encoder.encode(contents), replace));
}

/**
 * An already-running translator calls the same installed executable pathname after a manual upgrade. Its hook
 * has no format flag. Write what its still-running shim reads, not the new event format. The single-announcement
 * layout has a doubt/ directory; its shims scan calls/ by prefix, so its staging name must remain hidden.
 */
function announceLegacyLaunchSync(dir: string, call: AnnouncedCall): void {
  const name = `${call.conversationId}.${call.callId}`;
  const path = `${dir}/calls/${name}`;
  const legacyNames = call.names.map((alias) => alias.replace("/", "-"));
  if (existsSync(`${dir}/doubt`)) {
    publish(path, `${legacyNames.join(" ")}\n${call.command}`, true);
  } else {
    publish(`${path}.cmd`, call.command, false);
    publish(`${path}.id`, `${legacyNames.join("\n")}\n`, false);
  }
}

export type { LaunchWitnessFiles };
export { announceLegacyLaunchSync, createLaunchWitnessDirSync };
