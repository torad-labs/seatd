import { expect, onTestFinished, test } from "bun:test";
import { makeHome } from "./_harness.ts";
import { startRealHolder } from "./_real-holder.ts";

/*
 * Run only by holder-ends-with-test.e2e.test.ts, as a `bun test` of its own: a test that starts a real holder and
 * throws before it stops it, as a test whose setup fails after its holder started does. It prints the holder's pid so
 * the test that ran it can look for the holder once this run has exited.
 */

test("starts a holder and throws before it stops the holder", async () => {
  const home = await makeHome();
  onTestFinished(home.remove);
  const holder = await startRealHolder(home.rootDir);
  process.stdout.write(`holder pid ${holder.pid}\n`);
  // A setup step that fails after the holder started, before the test would stop it: this test fails by design.
  expect((): never => {
    throw new Error("setup failed after the holder started");
  }).not.toThrow();
});
