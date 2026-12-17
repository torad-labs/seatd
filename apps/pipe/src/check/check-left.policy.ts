import type { ProcessRow } from "./check-processes.policy.ts";

/*
 * What a check run says when a forced end leaves its folder because the process table could not be read: that the
 * translator was ended through its own handle, and whether anything else of the run was known, and if so which
 * processes were killed without being confirmed ended. It never names an empty list.
 */

/** What a forced end that could not read the table did. */
interface UnreadEnd {
  /** The processes the last reading showed running, killed but not confirmed ended. */
  readonly left: readonly ProcessRow[];
  /** Whether any reading of the table had finished before the end. */
  readonly hasReading: boolean;
}

/** Why a forced end that could not read the process table leaves the run's folder, and what it ended. */
function unreadWhy(ended: UnreadEnd): string {
  const unread = "the process table could not be read; the translator was ended through its own handle";
  if (!ended.hasReading) {
    return `${unread}, and no reading of the table had finished, so whatever else of the run may still run is not known`;
  }
  if (ended.left.length === 0) {
    return `${unread}, and the last reading showed nothing else of the run running`;
  }
  const pids = ended.left.map((row) => String(row.pid)).join(", ");
  return `${unread}, and process(es) ${pids}, which the last reading showed running, were killed but are not confirmed ended`;
}

export { unreadWhy };
