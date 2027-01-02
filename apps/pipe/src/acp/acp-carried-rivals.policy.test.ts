import { expect, test } from "bun:test";
import { emptyRootWhy } from "./acp-carried-rivals.policy.ts";

/*
 * What is at a recovery root's name, by what the system says of it, and whether a row of this build's can be under
 * it. A directory of another user's cannot be made by a test, so that case is decided here from what the system
 * would say of one.
 */

const SELF = 1000;
const ANOTHER = 1001;

test("a recovery root must be a directory belonging to this user if the platform names one", () => {
  const own = { isDirectory: true, uid: SELF };
  const foreign = { isDirectory: true, uid: ANOTHER };
  expect(emptyRootWhy(own, SELF)).toBeUndefined();
  expect(emptyRootWhy(foreign, SELF)).toBe("it is another user's");
  expect(emptyRootWhy(foreign, undefined)).toBeUndefined();
  for (const uid of [SELF, ANOTHER]) {
    expect(emptyRootWhy({ isDirectory: false, uid }, SELF), String(uid)).toBe("it is not a directory");
  }
});
