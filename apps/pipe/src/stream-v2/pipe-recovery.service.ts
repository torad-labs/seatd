import type { PathLease } from "@seatd/host/path-lease.port";
import { openPipeJournalFiles } from "../adapters/host-files/pipe-journal-files.adapter.ts";
import { boundIdentity } from "../adapters/host-files/pipe-sources.adapter.ts";

// Recovery only repairs storage under the exclusive writer lease. No command
// is retried, no socket is reopened, and a lost launcher is never certified.
function recoverCapture(directory: string, lease: PathLease | undefined): 0 | 2 {
  boundIdentity(directory);
  const lock = lease?.take(`${directory}/capture`);
  if (lock?.ok !== true) {
    throw new Error("capture still active or lease unavailable");
  }
  try {
    const identity = boundIdentity(directory);
    const opened = openPipeJournalFiles({ directory, source: identity.source, isExisting: true });
    try {
      const { journal } = opened;
      const status = journal.health().kind;
      if (status === "sealed") {
        return 0;
      }
      if (status !== "closedUnsealed") {
        if (opened.recovery.gapFrame === undefined) {
          const gap = journal.append({
            kind: "gap",
            reason: "stream-incomplete",
            stream: "journal",
            detail: "launcher lost before sealing",
          });
          if (!gap.ok) {
            throw new Error(gap.reason);
          }
        }
        const result = journal.seal(1);
        if (!result.ok) {
          throw new Error(result.reason);
        }
      }
      return 2;
    } finally {
      opened.close();
    }
  } finally {
    lock.value.release();
  }
}

export { recoverCapture };
