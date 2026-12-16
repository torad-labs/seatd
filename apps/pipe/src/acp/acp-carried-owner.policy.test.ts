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

test.each([
  { label: "the very record", read: WRITTEN, is: true },
  {
    label: "another connection's",
    read: owner({ generation: "22222222222222222222222222222222.1" }),
    is: false,
  },
  {
    label: "one recorded on a boot given empty",
    read: owner({ origin: { ...WRITTEN.origin, bootId: "" } }),
    is: false,
  },
  {
    label: "one recorded on a boot not named",
    read: owner({ origin: { ...WRITTEN.origin, bootId: undefined } }),
    is: false,
  },
  {
    label: "one recorded in another pid space",
    read: owner({ origin: { ...WRITTEN.origin, pidDomain: "pid:[2]" } }),
    is: false,
  },
  {
    label: "one of another session",
    read: owner({ session: { ...WRITTEN.session, id: "session-b" } }),
    is: false,
  },
  {
    label: "one of no session",
    read: owner({ session: { ...WRITTEN.session, id: undefined } }),
    is: false,
  },
  {
    label: "one of another launcher",
    read: owner({ session: { ...WRITTEN.session, launcher: OTHER_LAUNCHER } }),
    is: false,
  },
  {
    label: "one of another life of the launcher's pid",
    read: owner({ session: { ...WRITTEN.session, launcher: { ...LAUNCHER, start: "1" } } }),
    is: false,
  },
  {
    label: "one of no launcher",
    read: owner({ session: { ...WRITTEN.session, launcher: undefined } }),
    is: false,
  },
])("an owner record read as $label is the one its holder wrote: $is", ({ read, is }) => {
  expect(isOwnerAsWritten({ kind: "owner", owner: read }, WRITTEN)).toBe(is);
});

test("an owner record read back from the text its holder wrote is the one its holder wrote", () => {
  expect(ownerOf(ownerTextOf(WRITTEN))).toEqual(WRITTEN);
});

test("an owner record that is not there, or could not be read, is not the one its holder wrote", () => {
  expect(isOwnerAsWritten({ kind: "absent" }, WRITTEN)).toBe(false);
  expect(isOwnerAsWritten({ kind: "unknown" }, WRITTEN)).toBe(false);
});

/** The written record as text, with one of its fields put another way. */
function textWith(find: string, put: string): string {
  const text = ownerTextOf(WRITTEN);
  if (!text.includes(find)) {
    throw new Error(`the owner record has no ${find}`);
  }
  return text.replace(find, put);
}

test.each([
  { label: "no boot field", text: textWith(',"bootId":"boot-1"', "") },
  { label: "no pid space field", text: textWith('"pidDomain":"pid:[1]",', "") },
  { label: "no session id field", text: textWith('"id":"session-a",', "") },
  { label: "no launcher field", text: textWith(',"launcher":{"pid":3131,"start":"48200000"}', "") },
  { label: "a boot that is a number", text: textWith('"bootId":"boot-1"', '"bootId":1') },
  { label: "a session id that is a list", text: textWith('"id":"session-a"', '"id":["session-a"]') },
  { label: "a launcher with no start", text: textWith(',"start":"48200000"', "") },
  {
    label: "a launcher that is a word",
    text: textWith('{"pid":3131,"start":"48200000"}', '"3131.48200000"'),
  },
  { label: "a launcher whose pid is no process's", text: textWith('"pid":3131', '"pid":1') },
])(
  "an owner record with $label is not one in full: it names no owner, and is not taken for one that left the field unset",
  ({ text }) => {
    expect(ownerOf(text)).toBeUndefined();
  },
);

test("an owner record that says a field is unset says so in full, and reads as one", () => {
  const unset: FolderOwner = {
    generation: WRITTEN.generation,
    origin: { pidDomain: undefined, bootId: undefined },
    session: { id: undefined, launcher: undefined },
  };
  expect(ownerOf(ownerTextOf(unset))).toEqual(unset);
  expect(isOwnerAsWritten({ kind: "owner", owner: unset }, WRITTEN)).toBe(false);
});
