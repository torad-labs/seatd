import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

/*
 * A stand-in program in a scratch folder, for the integration tests of the adapters that run one of Linux's own
 * programs (systemctl). It is made with the file system alone, never a spawned mktemp, chmod or rm: the check
 * machines' runtime was seen leaving a spawn's end untold of (the daemon's run-control-command.ts), and a helper that
 * spawns would hang a test that never asks anything. node:fs lives here, in @seatd/host's Linux folder, because an
 * adapter's test outside the two file adapters may not reach it (11-bun-native-policy.md).
 */

/** What a program the shell may run as itself is chmodded to, the owner's read-write-execute. */
const PROGRAM_MODE = 0o755;

/** A new scratch folder under /tmp holding `name`, a shell script that runs `body`. */
export function scratchProgram(
  prefix: string,
  program: { readonly name: string; readonly body: string },
): { readonly folder: string; readonly path: string } {
  const folder = mkdtempSync(`/tmp/${prefix}-`);
  const path = `${folder}/${program.name}`;
  writeFileSync(path, `#!/bin/sh\n${program.body}\n`);
  chmodSync(path, PROGRAM_MODE);
  return { folder, path };
}

/** Removes a scratch folder and everything in it; one that is already gone is no error. */
export function removeScratch(folder: string): void {
  rmSync(folder, { recursive: true, force: true });
}
