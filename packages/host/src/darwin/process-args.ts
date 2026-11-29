/*
 * The environment in a macOS process's argument area, as `sysctl {CTL_KERN, KERN_PROCARGS2, pid}` copies it
 * (xnu's sysctl_procargsx): a 32-bit argc, the executable's path with NUL padding, argc NUL-terminated arguments,
 * the environment's `NAME=value` entries, an empty string, then the kernel's own "apple" strings
 * (`ptr_munge=`, `executable_file=`, …), which are not the environment. Nothing here does I/O.
 */

/** An environment longer than this is never read whole (the ProcessFacts contract's bound). */
const MAX_ENVIRONMENT_BYTES = 65_536;
const ARGC_BYTES = 4;
const NUL = 0;

/** What a process's argument area says of its environment. */
type EnvironmentRead =
  | { readonly kind: "variables"; readonly variables: ReadonlyMap<string, string | undefined> }
  | { readonly kind: "none" }
  | { readonly kind: "tooLong" }
  | { readonly kind: "malformed" };

/** The index of the next NUL at or after `from`, or the area's end. */
function endOfString(area: Uint8Array, from: number): number {
  const end = area.indexOf(NUL, from);
  if (end < 0) {
    return area.length;
  }
  return end;
}

/** Where the arguments start: past argc, the executable's path and the NULs that pad it. */
function argumentsStart(area: Uint8Array): number {
  let at = endOfString(area, ARGC_BYTES);
  while (at < area.length && area[at] === NUL) {
    at += 1;
  }
  return at;
}

/** Where the environment starts: past `argc` NUL-terminated arguments, or undefined when the area ends first. */
function environmentStart(area: Uint8Array): number | undefined {
  const argc = new DataView(area.buffer, area.byteOffset, area.byteLength).getInt32(0, true);
  let at = argumentsStart(area);
  for (let argument = 0; argument < argc; argument += 1) {
    if (at >= area.length) {
      return undefined;
    }
    at = endOfString(area, at) + 1;
  }
  return at;
}

/** The first value of each name among `NAME=value` entries, `undefined` for a name they lack, and no other name. */
function variablesOf(
  entries: readonly string[],
  names: readonly string[],
): ReadonlyMap<string, string | undefined> {
  const values = new Map<string, string | undefined>(names.map((name) => [name, undefined]));
  const found = new Set<string>();
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    const name = entry.slice(0, separator);
    if (separator > 0 && values.has(name) && !found.has(name)) {
      values.set(name, entry.slice(separator + 1));
      found.add(name);
    }
  }
  return values;
}

/**
 * The named variables of the environment in `area`. An area that ends at the last argument holds no environment,
 * which is what the kernel returns for a restricted binary as well as for one started with an empty environment, so
 * it is `none`, never "the variable is absent".
 */
function environmentIn(area: Uint8Array, names: readonly string[]): EnvironmentRead {
  if (area.length < ARGC_BYTES) {
    return { kind: "malformed" };
  }
  const start = environmentStart(area);
  if (start === undefined) {
    return { kind: "malformed" };
  }
  const entries: string[] = [];
  let at = start;
  while (at < area.length && area[at] !== NUL) {
    const end = endOfString(area, at);
    if (end - start > MAX_ENVIRONMENT_BYTES) {
      return { kind: "tooLong" };
    }
    entries.push(new TextDecoder().decode(area.subarray(at, end)));
    at = end + 1;
  }
  if (entries.length === 0) {
    return { kind: "none" };
  }
  return { kind: "variables", variables: variablesOf(entries, names) };
}

export { environmentIn, MAX_ENVIRONMENT_BYTES };
