import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";

/** `read`'s answer for `key`, read once and kept in `memo` after. */
function once<Key, Value extends object>(
  memo: Map<Key, Value>,
  entry: { readonly key: Key; read(): Value },
): Value {
  const kept = memo.get(entry.key);
  if (kept !== undefined) {
    return kept;
  }
  const value = entry.read();
  memo.set(entry.key, value);
  return value;
}

/**
 * The host's facts as one look reads them: each process's fact, children and environment asked of the host once,
 * however many walks of the look ask again, so a look costs one read of each process and a tree walked twice is walked
 * in memory. Identity is read afresh, since a walk up a process's parents reads each step twice to compare.
 */
function lookFacts(facts: ProcessFacts): ProcessFacts {
  const factsRead = new Map<number, ReturnType<ProcessFacts["fact"]>>();
  const childrenRead = new Map<number, Read<readonly number[]>>();
  const environmentsRead = new Map<string, ReturnType<ProcessFacts["environment"]>>();
  return {
    ...facts,
    fact: (pid: number): ReturnType<ProcessFacts["fact"]> =>
      once(factsRead, { key: pid, read: () => facts.fact(pid) }),
    children: (pid: number): Read<readonly number[]> =>
      once(childrenRead, { key: pid, read: () => facts.children(pid) }),
    environment: (pid: number, names: readonly string[]): ReturnType<ProcessFacts["environment"]> =>
      once(environmentsRead, { key: `${pid} ${names.join(" ")}`, read: () => facts.environment(pid, names) }),
  };
}

export { lookFacts };
