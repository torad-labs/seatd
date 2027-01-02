import { appendPrivateRecordSync } from "./private-record.adapter.ts";

/*
 * The token a launch is named by, which says for good whether the launch was announced with its record that no stop
 * was begun on it (`unsignalled/<token>`, `launch-carry-files.adapter.ts`). A stop reads a launch that has neither
 * that record nor a stop's mark as one that lost what was done to it, and sends it nothing; that is only true of a
 * launch that had the record to lose. The hook that announces a launch is the installed program, which can be older
 * or newer than the translator that reads the folder, so which it was is said by the launch's own name, where it
 * cannot be lost apart from the launch: version 7 with the record made, version 4 without. A hook older than the
 * record names every launch by version 4, as does this one in a folder that has no place for the record.
 */

/** Where a token says its version, and the version of one announced with its record of no stop made. */
const TOKEN_VERSION_AT = 14;
const RECORDED_VERSION = "7";

/** Names a launch being announced in `dir`, making its record of no stop where the folder has a place for one. */
function mintLaunchTokenSync(dir: string): string {
  const token = Bun.randomUUIDv7();
  const wrote = appendPrivateRecordSync(
    { folders: [dir, `${dir}/unsignalled`], path: `${dir}/unsignalled/${token}` },
    { text: "", making: "new" },
  );
  if (wrote.kind === "written") {
    return token;
  }
  return crypto.randomUUID();
}

/** Whether the launch was announced with that record made: only then does having neither it nor a mark say a loss. */
function wasAnnouncedUnsignalled(token: string): boolean {
  return token.charAt(TOKEN_VERSION_AT) === RECORDED_VERSION;
}

export { mintLaunchTokenSync, wasAnnouncedUnsignalled };
