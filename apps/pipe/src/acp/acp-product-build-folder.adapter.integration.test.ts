import { expect, test } from "bun:test";
import { nameOf, PREFIX, startTokenOf } from "./_acp-product-build-folder.adapter.ts";
import { ADAPTER, claimer, exists, RUNTIME, run, stopped } from "./_acp-product-build-folder-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * The folder a test process builds the packaged launcher into: its own, made exclusively, its owner in its name;
 * removed by a helper tied to the process by a pipe, whatever ended the process; and, were the helper itself killed,
 * removed by the next build once the owner its name carries is no longer that process, never when its name carries none.
 * Each case runs the adapter in processes of its own, which is the only way two builds can be made at once.
 */

const BUILD_ADAPTER = `${import.meta.dir}/_acp-product-build.adapter.ts`;
/** A zone no machine of ours sits in: a run there reads a live process's start as other text than a run here. */
const OTHER_ZONE = "Pacific/Kiritimati";
const SAYS_FAILURE_ONCE = `
import { packagedPipe } from "${BUILD_ADAPTER}";
const outcomes = await Promise.allSettled([packagedPipe(), packagedPipe(), packagedPipe()]);
console.log(JSON.stringify(outcomes.map((outcome) => (outcome.status === "rejected" ? String(outcome.reason) : "built"))));
`;
/** A test file that claims the folder in one test and times out in another, run as the check runs the suite. */
const TEST_RUN = `
import { test } from "bun:test";
import { claimBuildFolder } from "${ADAPTER}";

test("claims the folder", async () => {
  await Bun.write("where", await claimBuildFolder());
});

test("times out", async () => {
  await new Promise(() => {});
}, 200);
`;
/** A process that claims its folder and ends at once, so its folder is left to vanish while others sweep. */
const CLAIMS_AND_ENDS = `
import { claimBuildFolder } from "${ADAPTER}";
await claimBuildFolder();
`;
const BUILDER_COUNT = 2;
const SWEEPER_COUNT = 6;
const CLAIMS_EACH = 15;
const NO_FILE = "/tmp/seatd-acp-no-such-pipe";
const LONG_AGO = "Thu_Jan_1_00_00_00_1970";

/** A folder as an earlier process left it, under `name`. */
async function leftFolder(name: string): Promise<string> {
  const folder = `/tmp/${name}`;
  await Bun.$`mkdir -p ${folder}`.quiet();
  return folder;
}

test("two processes building at once each get a folder of their own, and both are removed once they end", async () => {
  const claimers = await Promise.all(Array.from({ length: BUILDER_COUNT }, () => claimer()));
  const folders = claimers.map((claimed) => claimed.folder);
  expect(new Set(folders).size).toBe(BUILDER_COUNT);
  expect(folders.every(exists)).toBe(true);
  expect(await Promise.all(claimers.map(stopped))).toEqual([0, 0]);
  await waitUntil(() => folders.every((folder) => !exists(folder)), "both build folders to be removed");
});

test("a process killed outright has its folder removed afterwards", async () => {
  const claimed = await claimer();
  expect(exists(claimed.folder)).toBe(true);
  claimed.process.kill("SIGKILL");
  await claimed.process.exited;
  await waitUntil(() => !exists(claimed.folder), "the killed process's folder to be removed");
});

test("a root that ends in a space is told to the helper exactly, and the folder is removed from it", async () => {
  const base = (await Bun.$`mktemp -d /tmp/acpt.XXXXXX`.quiet().text()).trim();
  const root = `${base}/two words `;
  try {
    await Bun.$`mkdir ${root}`.quiet();
    const claimed = await claimer(root);
    expect(exists(claimed.folder)).toBe(true);
    expect(await stopped(claimed)).toBe(0);
    await waitUntil(() => !exists(claimed.folder), "the folder in a root that ends in a space to be removed");
  } finally {
    await Bun.$`rm -rf ${base}`.quiet();
  }
});

test("a folder whose owner is gone is removed by the next build, and one whose owner is there (in any time zone) or is not named is not", async () => {
  const dead = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" });
  const deadStart = startTokenOf(dead.pid);
  dead.kill("SIGKILL");
  await dead.exited;
  const ownerGone = await leftFolder(nameOf(dead.pid, deadStart));
  const reusedNumber = await leftFolder(nameOf(process.pid, LONG_AGO));
  const ownerThere = await leftFolder(nameOf(process.pid, startTokenOf(process.pid)));
  const startUnknown = await leftFolder(nameOf(dead.pid, "unknown"));
  const noOwner = await leftFolder(`${PREFIX}left-unrecorded-${crypto.randomUUID()}`);
  const garbled = await leftFolder(`${PREFIX}not-an-owner`);
  const elsewhere = await claimer(undefined, Object.fromEntries([["TZ", OTHER_ZONE]]));
  const next = await claimer();
  try {
    expect([ownerGone, reusedNumber].map(exists)).toEqual([false, false]);
    expect([ownerThere, startUnknown, noOwner, garbled, elsewhere.folder].map(exists)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  } finally {
    await stopped(next);
    await Bun.$`rm -rf ${ownerThere} ${startUnknown} ${noOwner} ${garbled}`.quiet();
  }
  await stopped(elsewhere);
  await waitUntil(
    () => !exists(elsewhere.folder),
    "the folder of the run in another zone to be removed after it ended",
  );
});

/** What went wrong in each of `CLAIMS_EACH` claims made one after another, the earlier ones' folders vanishing meanwhile. */
async function claimsInTurn(): Promise<string[]> {
  const wrong: string[] = [];
  for (let claim = 0; claim < CLAIMS_EACH; claim += 1) {
    const child = run(CLAIMS_AND_ENDS);
    const [said, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0 || said.length > 0) {
      wrong.push(`exit ${code}: ${said.trim()}`);
    }
  }
  return wrong;
}

test("claims made while other runs' folders vanish all succeed, and none says anything on stderr", async () => {
  const wrong = (await Promise.all(Array.from({ length: SWEEPER_COUNT }, claimsInTurn))).flat();
  expect(wrong).toEqual([]);
});

test("a build that failed is said once, with its cause, and the tests after it are told it failed", async () => {
  const child = run(SAYS_FAILURE_ONCE, Object.fromEntries([["SEATD_PIPE_UNDER_TEST", NO_FILE]]));
  const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const said: string[] = JSON.parse(out);
  expect(said.filter((outcome) => outcome.includes(`names no file: ${NO_FILE}`))).toHaveLength(1);
  expect(said.filter((outcome) => outcome.includes("could not be built for this run"))).toHaveLength(2);
});

test("the helper is no dangling process and does not keep `bun test` from exiting, and removes the folder after", async () => {
  const folder = (await Bun.$`mktemp -d /tmp/acpw.XXXXXX`.quiet().text()).trim();
  try {
    await Bun.write(`${folder}/claims.test.ts`, TEST_RUN);
    const child = Bun.spawn({
      cmd: [RUNTIME, "test", "--parallel=4", "--no-isolate", "--max-concurrency=4", "claims.test.ts"],
      cwd: folder,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(`${out}\n${err}`).toContain("(pass) claims the folder");
    expect(`${out}\n${err}`).not.toContain("dangling");
    const built = (await Bun.file(`${folder}/where`).text()).trim();
    await waitUntil(() => !exists(built), "the run's build folder to be removed");
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});
