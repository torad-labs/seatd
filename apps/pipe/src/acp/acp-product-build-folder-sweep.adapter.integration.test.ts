import { afterAll, expect, test } from "bun:test";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { nameOf, oldRecordOf, PREFIX, startTokenOf } from "./_acp-product-build-folder.adapter.ts";
import {
  claimer,
  claimsAndWaits,
  exists,
  madeAt,
  madeFolder,
  oldClaimer,
  oldClaimsIn,
  oldSweep,
  pathWith,
  removalEnding,
  removeMadeFolders,
  run,
  startTextOf,
  stopped,
} from "./_acp-product-build-folder-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * Which folders a build removes when it sweeps: those whose name carries an owner that is gone, and, for folders made
 * before the owner was put in the name, those whose record names one; never one whose owner it cannot prove gone. Each
 * case sweeps in a root of its own, so no other test's folders are in it.
 */
afterAll(removeMadeFolders);
afterAll(endOwned);

/** A zone no machine of ours sits in: a run there reads a live process's start as other text than a run here. */
const OTHER_ZONE = "Pacific/Kiritimati";
const LONG_AGO = "Thu_Jan_1_00_00_00_1970";
const LONG_AGO_TEXT = "Thu Jan  1 00:00:00 1970";
/** A `ps` that says a start made of the locale it is given, so a sweeper and an owner under other locales disagree. */
const PS_SAYING_ITS_LOCALE = `#!/bin/sh
echo "Thu Dec 17 08:04:45 2026 \${LC_ALL}"
`;
const LIVE_EACH = 4;
const KILLED_EACH = 40;

/** A process that ended: its number, and its start as the names and the records of its folders say it. */
async function deadProcess(): Promise<{
  readonly pid: number;
  readonly token: string;
  readonly text: string;
}> {
  const dead = owning(Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" }));
  const gone = { pid: dead.pid, token: startTokenOf(dead.pid), text: startTextOf(dead.pid) };
  dead.kill("SIGKILL");
  await dead.exited;
  return gone;
}

/** A folder made before the owner was put in the name, with the record it held (none when `record` is not given). */
async function oldFolder(root: string, record?: string): Promise<string> {
  const folder = await madeAt(`${root}/${PREFIX}${crypto.randomUUID()}`);
  if (record !== undefined) {
    await Bun.write(`${folder}/owner`, record);
  }
  return folder;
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

test("a folder made before the owner was in the name is removed when its record names a gone owner, and kept when it names a live one or none", async () => {
  const root = await madeFolder();
  const dead = await deadProcess();
  const ownerGone = await oldFolder(root, `${dead.pid} ${dead.text}`);
  const reusedNumber = await oldFolder(root, `${process.pid} ${LONG_AGO_TEXT}`);
  const ownerThere = await oldFolder(root, `${process.pid} ${startTextOf(process.pid)}`);
  const noRecord = await oldFolder(root);
  const garbled = await oldFolder(root, "not an owner");
  const emptyRecord = await oldFolder(root, "");
  const truncated = await oldFolder(root, `${dead.pid}`);
  const next = await claimer(root);
  expect([ownerGone, reusedNumber].map(exists)).toEqual([false, false]);
  expect([ownerThere, noRecord, garbled, emptyRecord, truncated].map(exists)).toEqual([
    true,
    true,
    true,
    true,
    true,
  ]);
  await stopped(next);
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

/** What a folder's `owner` file says; nothing when it has none. */
async function recordIn(folder: string): Promise<string> {
  const file = Bun.file(`${folder}/owner`);
  if (!(await file.exists())) {
    return "";
  }
  return await file.text();
}

/**
 * The names in `root`, apart from `kept`, that a sweep could prove dead: any but a folder from before the names whose
 * record is not one the adapter can read an owner from (none, empty, cut short), which no sweep can prove dead.
 */
async function leftBesides(root: string, kept: readonly string[]): Promise<string[]> {
  const old = new RegExp(`^${PREFIX}[0-9a-f-]{36}$`, "u");
  const left: string[] = [];
  for (const name of new Bun.Glob("*").scanSync({ cwd: root, onlyFiles: false })) {
    const isUnprovable = old.test(name) && oldRecordOf(await recordIn(`${root}/${name}`)) === undefined;
    if (!(kept.includes(name) || isUnprovable)) {
      left.push(name);
    }
  }
  return left;
}

/** A process of the kind its place says: a build as it is now, or as it was made before the owner was put in the name. */
function claimerSource(root: string, at: number): string {
  if (at % 2 === 0) {
    return claimsAndWaits(root);
  }
  return oldClaimsIn(root);
}

test("an old-style folder whose record is empty or cut short is one no sweep can prove dead, and is not counted as left", async () => {
  const root = await madeFolder();
  const dead = await deadProcess();
  const emptyRecord = await oldFolder(root, "");
  const truncated = await oldFolder(root, `${dead.pid}`);
  const noRecord = await oldFolder(root);
  const provable = await oldFolder(root, `${dead.pid} ${dead.text}`);
  const next = await claimer(root);
  expect(await oldSweep(root)).toBe(0);
  expect([emptyRecord, truncated, noRecord].map(exists)).toEqual([true, true, true]);
  expect(exists(provable)).toBe(false);
  expect(await leftBesides(root, [next.folder.slice(root.length + 1)])).toEqual([]);
  await stopped(next);
});

test("claimers of both kinds killed at any moment, one sweep of each kind leaves nothing it can tell is dead and loses no live folder", async () => {
  const root = await madeFolder();
  const live = [
    ...(await Promise.all(Array.from({ length: LIVE_EACH }, () => claimer(root)))),
    ...(await Promise.all(Array.from({ length: LIVE_EACH }, () => oldClaimer(root)))),
  ];
  const killed = Array.from({ length: KILLED_EACH * 2 }, (_, at) => ({
    child: run(claimerSource(root, at)),
    after: Math.floor(at / 2),
  }));
  await Promise.all(
    killed.map(async ({ child, after }) => {
      await Bun.sleep(after);
      child.kill("SIGKILL");
      await child.exited;
    }),
  );
  const next = await claimer(root);
  expect(await oldSweep(root)).toBe(0);
  expect(live.every((claimed) => exists(claimed.folder))).toBe(true);
  const names = [...live, next].map((claimed) => claimed.folder.slice(root.length + 1));
  expect(await leftBesides(root, names)).toEqual([]);
  expect(await Promise.all([...live, next].map(stopped))).toEqual(
    Array.from({ length: LIVE_EACH * 2 + 1 }, () => 0),
  );
});
