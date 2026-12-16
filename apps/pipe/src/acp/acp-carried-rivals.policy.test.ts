import { expect, test } from "bun:test";
import { emptyRootWhy } from "./acp-carried-rivals.policy.ts";

/*
 * What is at a recovery root's name, by what the system says of it, and whether a row of this build's can be under
 * it. A directory of another user's cannot be made by a test, so that case is decided here from what the system
 * would say of one.
 */

const SELF = 1000;
const ANOTHER = 1001;

test.each([
  {
    label: "a directory of this user's own",
    stat: { isDirectory: true, uid: SELF },
    self: SELF,
    why: undefined,
  },
  {
    label: "a directory of another user's",
    stat: { isDirectory: true, uid: ANOTHER },
    self: SELF,
    why: "it is another user's",
  },
  {
    label: "what is no directory, of this user's own",
    stat: { isDirectory: false, uid: SELF },
    self: SELF,
    why: "it is not a directory",
  },
  {
    label: "what is no directory, of another user's",
    stat: { isDirectory: false, uid: ANOTHER },
    self: SELF,
    why: "it is not a directory",
  },
  {
    label: "a directory where the platform names no user",
    stat: { isDirectory: true, uid: ANOTHER },
    self: undefined,
    why: undefined,
  },
])(
  "$label at a recovery root's name holds no row only when no writer of this build would write under it",
  ({ stat, self, why }) => {
    expect(emptyRootWhy(stat, self)).toBe(why);
  },
);
