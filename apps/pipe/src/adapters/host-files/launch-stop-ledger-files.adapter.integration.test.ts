import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isInLedgerSync, writeLedgerSync } from "./launch-stop-ledger-files.adapter.ts";
import { removeEndedLaunchDirSync, removeLaunchWitnessDirSync } from "./launch-witness-files.adapter.ts";

/*
 * What a stop did to a launch, kept outside its folder, outlives every removal of the folder but one made once each
 * of its launches was verified ended: a launch may still run after its folder went for another reason, and a copy of
 * the folder put back must still show that a stop signalled it.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A folder of one launch a stop signalled, in a recovery root of its own. */
function signalledFolder(): { readonly dir: string; readonly token: string } {
  const root = realpathSync(mkdtempSync("/tmp/seatd-ledger-test-"));
  roots.push(root);
  const dir = `${root}/seatd-pipe-launches-${crypto.randomUUID()}`;
  const token = crypto.randomUUID();
  mkdirSync(`${dir}/launches`, { recursive: true, mode: PRIVATE_FOLDER });
  writeFileSync(`${dir}/launches/${token}`, "", { mode: PRIVATE_FILE });
  writeLedgerSync(dir, "signalled", token);
  return { dir, token };
}

test("a folder removed with a launch of it not verified ended leaves what its stop did to that launch", () => {
  const { dir, token } = signalledFolder();
  removeLaunchWitnessDirSync(dir);
  expect(isInLedgerSync(dir, "signalled", token)).toBe(true);
});

test("a folder removed once its launches were verified ended takes what its stops did to those alone", () => {
  const { dir, token } = signalledFolder();
  const later = crypto.randomUUID();
  writeLedgerSync(dir, "signalled", later);
  // A launch that came into the folder after its launches were read and verified is not among them.
  removeEndedLaunchDirSync(dir, [token]);
  expect([isInLedgerSync(dir, "signalled", token), isInLedgerSync(dir, "signalled", later)]).toEqual([
    false,
    true,
  ]);
});
