import { expect, test } from "bun:test";
import { LAUNCHER, OTHER_LAUNCHER, owner } from "./_acp-carried-fixtures.ts";
import { isOwnerAsWritten } from "./acp-carried-owner.policy.ts";
import { type FolderOwner, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";

/*
 * Whether a folder is still the one its holder wrote, which is asked before anything of it is removed or signalled
 * through. A row read wrongly here lets a folder be removed, a row be retired or a command be stopped on a record
 * that someone else wrote, or that says something else than its holder did.
 */

const WRITTEN: FolderOwner = owner();

test("the exact owner record matches until any one identifying field changes", () => {
  const read = ownerOf(ownerTextOf(WRITTEN));
  expect(read).toEqual(WRITTEN);
  expect(isOwnerAsWritten({ kind: "absent" }, WRITTEN)).toBe(false);
  expect(isOwnerAsWritten({ kind: "unknown" }, WRITTEN)).toBe(false);
  expect(isOwnerAsWritten({ kind: "owner", owner: WRITTEN }, WRITTEN)).toBe(true);
  for (const changed of [
    owner({ generation: "22222222222222222222222222222222.1" }),
    owner({ origin: { ...WRITTEN.origin, bootId: "" } }),
    owner({ origin: { ...WRITTEN.origin, bootId: undefined } }),
    owner({ origin: { ...WRITTEN.origin, pidDomain: "pid:[2]" } }),
    owner({ session: { ...WRITTEN.session, id: "session-b" } }),
    owner({ session: { ...WRITTEN.session, id: undefined } }),
    owner({ session: { ...WRITTEN.session, launcher: OTHER_LAUNCHER } }),
    owner({ session: { ...WRITTEN.session, launcher: { ...LAUNCHER, start: "1" } } }),
    owner({ session: { ...WRITTEN.session, launcher: undefined } }),
  ]) {
    expect(isOwnerAsWritten({ kind: "owner", owner: changed }, WRITTEN), ownerTextOf(changed)).toBe(false);
  }
});
