import type { ProcessFacts, Read } from "../process-facts.port.ts";
import { isOwnTable, unreadable } from "./proc-root.ts";
import { linuxStartsAs } from "./start-forms.ts";

/*
 * What Linux's reader answers over a /proc that is not this process's own (proc-root.ts, `isOwnTable`): nothing. Each
 * pid in it may name another process than the one this process knows by that number.
 */

/**
 * Facts over the table at `root` when it is not this process's own, every read unreadable, since each pid in it may
 * name another process than the one this process knows by it; undefined when it is this process's own.
 */
export function foreignTableOf(root: string): ProcessFacts | undefined {
  if (isOwnTable(root)) {
    return undefined;
  }
  const notOurs = (): Read<never> => unreadable(`${root} is not this process's own process table`);
  return {
    isReadByThread: true,
    fact: notOurs,
    identity: notOurs,
    threads: notOurs,
    children: notOurs,
    hasTerminalInputWait: (): boolean => false,
    openFiles: notOurs,
    openPaths: notOurs,
    environment: notOurs,
    use: notOurs,
    onTerminal: notOurs,
    ofUser: notOurs,
    inGroup: notOurs,
    startAs: linuxStartsAs(root),
  };
}
