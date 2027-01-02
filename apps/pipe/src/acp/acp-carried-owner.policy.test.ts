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

/** The written record as text, with one of its fields put another way. */
function textWith(find: string, put: string): string {
  const text = ownerTextOf(WRITTEN);
  if (!text.includes(find)) {
    throw new Error(`the owner record has no ${find}`);
  }
  return text.replace(find, put);
}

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

test("an owner record with a field left out or of another kind names no owner: it is not one that left the field unset", () => {
  for (const [damage, text] of [
    ["no boot field", textWith(',"bootId":"boot-1"', "")],
    ["no pid space field", textWith('"pidDomain":"pid:[1]",', "")],
    ["no session id field", textWith('"id":"session-a",', "")],
    ["no launcher field", textWith(',"launcher":{"pid":3131,"start":"48200000"}', "")],
    ["a boot that is a number", textWith('"bootId":"boot-1"', '"bootId":1')],
    ["a session id that is a list", textWith('"id":"session-a"', '"id":["session-a"]')],
    ["a launcher with no start", textWith(',"start":"48200000"', "")],
    ["a launcher that is a word", textWith('{"pid":3131,"start":"48200000"}', '"3131.48200000"')],
    ["a launcher whose pid is no process's", textWith('"pid":3131', '"pid":1')],
  ] as const) {
    expect(ownerOf(text), damage).toBeUndefined();
  }
});
