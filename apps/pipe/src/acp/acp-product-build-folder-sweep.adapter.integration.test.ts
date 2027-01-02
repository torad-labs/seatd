import { afterAll, expect, test } from "bun:test";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { nameOf, PREFIX, startTokenOf } from "./_acp-product-build-folder.adapter.ts";
import {
  claimer,
  claimsAndWaits,
  exists,
  madeAt,
  madeFolder,
  pathWith,
  removalEnding,
  removeMadeFolders,
  run,
  stopped,
} from "./_acp-product-build-folder-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * Which folders a build removes when it sweeps: those whose name carries an owner that is gone, never one whose
 * owner it cannot prove gone. Each case sweeps in a root of its own, so no other test's folders are in it.
 */
afterAll(removeMadeFolders);
afterAll(endOwned);

/** A zone no machine of ours sits in: a run there reads a live process's start as other text than a run here. */
const OTHER_ZONE = "Pacific/Kiritimati";
const LONG_AGO = "Thu_Jan_1_00_00_00_1970";
/** A `ps` that says a start made of the locale it is given, so a sweeper and an owner under other locales disagree. */
const PS_SAYING_ITS_LOCALE = `#!/bin/sh
echo "Thu Dec 17 08:04:45 2026 \${LC_ALL}"
`;
const LIVE = 4;
const KILLED = 40;

/** A process that ended: its number, and its start as the names of its folders say it. */
async function deadProcess(): Promise<{ readonly pid: number; readonly token: string }> {
  const dead = owning(Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" }));
  const gone = { pid: dead.pid, token: startTokenOf(dead.pid) };
  dead.kill("SIGKILL");
  await dead.exited;
  return gone;
}

test("a folder whose name carries a gone owner is removed by the next build, and one whose owner is there (in any time zone) or is not named is not", async () => {
  const root = await madeFolder();
  const dead = await deadProcess();
  const ownerGone = await madeAt(`${root}/${nameOf(dead.pid, dead.token)}`);
  const reusedNumber = await madeAt(`${root}/${nameOf(process.pid, LONG_AGO)}`);
  const ownerThere = await madeAt(`${root}/${nameOf(process.pid, startTokenOf(process.pid))}`);
  const startUnknown = await madeAt(`${root}/${nameOf(dead.pid, "unknown")}`);
  const noOwner = await madeAt(`${root}/${PREFIX}left-unrecorded-${crypto.randomUUID()}`);
  const garbled = await madeAt(`${root}/${PREFIX}not-an-owner`);
  const extraParts = await madeAt(`${root}/${nameOf(dead.pid, dead.token)}-extra`);
  const elsewhere = await claimer(root, Object.fromEntries([["TZ", OTHER_ZONE]]));
  const next = await claimer(root);
  expect([ownerGone, reusedNumber].map(exists)).toEqual([false, false]);
  expect([ownerThere, startUnknown, noOwner, garbled, extraParts, elsewhere.folder].map(exists)).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
  await stopped(next);
  await stopped(elsewhere);
  await waitUntil(
    () => !exists(elsewhere.folder),
    "the folder of the run in another zone to be removed after it ended",
    { ending: removalEnding(elsewhere) },
  );
});

test("the start is read in one locale, so an owner and a sweeper under other locales agree that the owner is there", async () => {
  const root = await madeFolder();
  const bin = await pathWith("sh", "cat", "rm");
  await Bun.write(`${bin}/ps`, PS_SAYING_ITS_LOCALE);
  await Bun.$`chmod +x ${bin}/ps`.quiet();
  const under = (locale: string): Record<string, string> =>
    Object.fromEntries([
      ["PATH", bin],
      ["LC_ALL", locale],
    ]);
  const owner = await claimer(root, under("xx_XX.UTF-8"));
  const sweeper = await claimer(root, under("yy_YY.UTF-8"));
  expect(exists(owner.folder)).toBe(true);
  await stopped(sweeper);
  await stopped(owner);
});

/** The names in `root`, apart from `kept`. */
function leftBesides(root: string, kept: readonly string[]): string[] {
  const names = [...new Bun.Glob("*").scanSync({ cwd: root, onlyFiles: false })];
  return names.filter((name) => !kept.includes(name));
}

test("claimers killed at any moment, the next build's sweep leaves no dead folder and loses no live one", async () => {
  const root = await madeFolder();
  const live = await Promise.all(Array.from({ length: LIVE }, () => claimer(root)));
  const killed = Array.from({ length: KILLED }, (_, at) => ({ child: run(claimsAndWaits(root)), after: at }));
  await Promise.all(
    killed.map(async ({ child, after }) => {
      await Bun.sleep(after);
      child.kill("SIGKILL");
      await child.exited;
    }),
  );
  const next = await claimer(root);
  expect(live.every((claimed) => exists(claimed.folder))).toBe(true);
  const names = [...live, next].map((claimed) => claimed.folder.slice(root.length + 1));
  expect(leftBesides(root, names)).toEqual([]);
  expect(await Promise.all([...live, next].map(stopped))).toEqual(Array.from({ length: LIVE + 1 }, () => 0));
});
