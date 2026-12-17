import type { ProcessFacts, Read } from "./process-facts.port.ts";

/*
 * A user who runs far more processes than any seat holds (macOS allows 10,666 a user): the host's own facts, with the
 * list of the user's processes lengthened by pids no process has, so every read of them answers as the host does for
 * a process that is gone. What the test changes is the process table, the edge; every reading over it is real.
 */

/** Above Linux's largest pid (2^22) and macOS's (99,999), so no process has any pid from here on. */
const FIRST_ABSENT_PID = 4_300_000;

/** The host's facts, with `extra` more processes listed for the user than it runs. */
export function crowdedFacts(facts: ProcessFacts, crowd: { readonly extra: number }): ProcessFacts {
  return {
    ...facts,
    ofUser: (): Read<readonly number[]> => {
      const listed = facts.ofUser();
      if (listed.kind !== "known") {
        return listed;
      }
      const absent = Array.from({ length: crowd.extra }, (_, index) => FIRST_ABSENT_PID + index);
      return { kind: "known", value: [...listed.value, ...absent] };
    },
  };
}
