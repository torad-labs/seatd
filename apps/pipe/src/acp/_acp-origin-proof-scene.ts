import type { FolderOrigin } from "./acp-carried-records.policy.ts";

/*
 * A command left running in a folder nobody holds, and the translators that come upon the folder after: one of
 * another session, which sweeps, and one that resumes the folder's session. Where each of them runs is what it is
 * told (`host`), as a real one is told by its platform: the machine's own id on Linux, the one name every Mac has on
 * macOS. So each case of `acp-origin-proof*.adapter.integration.test.ts` runs on either system, with real witnesses,
 * hook, shims, records, lease and process reads, and a real shell that says each stop signal it is sent.
 */

const BEFORE = "22222222-2222-4222-8222-222222222222";

function at(pidDomain: string | undefined, bootId: string | undefined): FolderOrigin {
  return { pidDomain, bootId };
}

export { at, BEFORE };
