/** An environment longer than this is never read whole (the ProcessFacts contract's bound). */
export const MAX_ENVIRONMENT_BYTES: number = 65_536;

/** The first value of each name among `NAME=value` entries, `undefined` for a name they lack, and no other name. */
export function variablesOf(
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
