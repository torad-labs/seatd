import type { InboxFolder, InboxFolderError } from "#features/messaging/inbox-folder.port.ts";
import { err, type Result } from "#kernel/result.ts";
import { createInboxFolder } from "../src/adapters/host-files/inbox-folder.adapter.ts";
import { runDaemonEntry } from "../src/daemon-entry.ts";

/*
 * Pre-short-inbox daemon fixture for upgrade/rollback E2E tests: binds sockets strictly in `<root>/inbox/<seat>.sock`
 * and refuses a symlinked `<root>/inbox` directory exactly as releases before short inbox placement do.
 */

function legacyDirectInboxFolder(root: string): InboxFolder {
  const path = `${root}/inbox`;
  const direct = createInboxFolder({ root });
  return {
    ...direct,
    path,
    prepare(): Result<void, InboxFolderError> {
      if (Bun.spawnSync(["test", "-L", path]).exitCode === 0) {
        return err({ path, detail: "the inbox folder is not an owner-only directory" });
      }
      return direct.prepare();
    },
  };
}

await runDaemonEntry([], { inboxFolder: legacyDirectInboxFolder(Bun.env.SEATD_ROOT ?? "") });
