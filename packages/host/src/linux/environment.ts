import { closeSync, openSync, readSync } from "node:fs";
import { MAX_ENVIRONMENT_BYTES, variablesOf } from "../environment-variables.ts";

/*
 * The named variables of a Linux process's environment, from /proc/<pid>/environ (proc(5)): NUL-separated
 * `NAME=value` entries, read once and never whole past the contract's bound.
 */

/** The named variables in the environ file at `path`, or undefined when it is longer than the bound; a failed read throws. */
function variablesAt(
  path: string,
  names: readonly string[],
): ReadonlyMap<string, string | undefined> | undefined {
  const descriptor = openSync(path, "r");
  try {
    const bytes = new Uint8Array(MAX_ENVIRONMENT_BYTES + 1);
    const length = readSync(descriptor, bytes, 0, bytes.length, null);
    if (length > MAX_ENVIRONMENT_BYTES) {
      return undefined;
    }
    return variablesOf(new TextDecoder().decode(bytes.subarray(0, length)).split("\0"), names);
  } finally {
    closeSync(descriptor);
  }
}

export { variablesAt };
