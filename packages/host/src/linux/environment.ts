import { closeSync, openSync, readSync } from "node:fs";

/*
 * The named variables of a Linux process's environment, from /proc/<pid>/environ (proc(5)): NUL-separated
 * `NAME=value` entries, read once and never whole past the contract's bound.
 */

/** An environment longer than this is never read whole (the ProcessFacts contract's bound). */
const MAX_ENVIRONMENT_BYTES = 65_536;

/** The first value of each name, `undefined` for a name the text lacks, and no other name. */
function variablesOf(text: string, names: readonly string[]): ReadonlyMap<string, string | undefined> {
  const values = new Map<string, string | undefined>(names.map((name) => [name, undefined]));
  const found = new Set<string>();
  for (const entry of text.split("\0")) {
    const separator = entry.indexOf("=");
    const name = entry.slice(0, separator);
    if (separator > 0 && values.has(name) && !found.has(name)) {
      values.set(name, entry.slice(separator + 1));
      found.add(name);
    }
  }
  return values;
}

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
    return variablesOf(new TextDecoder().decode(bytes.subarray(0, length)), names);
  } finally {
    closeSync(descriptor);
  }
}

export { MAX_ENVIRONMENT_BYTES, variablesAt };
