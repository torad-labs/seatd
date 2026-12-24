import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { layFakeAgy, removeAgyFolder } from "./_acp-fake-agy-control.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * How a test removes the folder its stand-in `agy` ran in (`removeAgyFolder`). What `agy` started may still write there
 * when a translator was stopped in the middle of a turn, and the system then removes the folder only in part. That is
 * no failure of the test, which had passed.
 */

afterAll(endOwned);

/** Long enough for the first try to have failed. */
const FIRST_TRY_MS = 50;

test("a folder that cannot be removed yet is removed once it can", async () => {
  const root = `/tmp/seatd-acp-agy-folder-${crypto.randomUUID()}`;
  await layFakeAgy(root, {});
  await Bun.write(`${root}/held/file`, "");
  await Bun.$`chmod 500 ${root}/held`.quiet();
  const removal = removeAgyFolder(root);
  await Bun.sleep(FIRST_TRY_MS);
  expect(peerPathExists(`${root}/held/file`)).toBe(true);
  await Bun.$`chmod 700 ${root}/held`.quiet();
  await removal;
  expect(peerPathExists(root)).toBe(false);
});
