import { expect, test } from "bun:test";
import { startSignedIn } from "./agy-sign-in.service.ts";

/* Two sessions that start `agy` at once share one password store, and the file `agy` keeps about it. */

test("a sign-out is not believed when another session took the file away as this agy started", async () => {
  let isNoted = true;
  let starts = 0;
  const started = await startSignedIn(
    () => {
      starts += 1;
      if (isNoted) {
        // The other session's agy said the same, and that session removes the file first.
        isNoted = false;
        return Promise.reject(new Error("authentication failed or timed out"));
      }
      return Promise.resolve("signed in");
    },
    { retryPasswordStore: () => Promise.resolve(isNoted), log: (): void => undefined },
  );
  expect(started).toBe("signed in");
  expect(starts).toBe(2);
});
