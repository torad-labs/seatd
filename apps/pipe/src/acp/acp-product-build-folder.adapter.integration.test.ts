import { afterAll, expect, test } from "bun:test";
import { endOwned, ownChild, owning } from "./_acp-owned-processes.ts";
import { PREFIX } from "./_acp-product-build-folder.adapter.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * The folder a test process builds the packaged launcher into: its own, made exclusively; removed by a helper tied to the
 * process by a pipe, whatever ended the process; and, were the helper itself killed, removed by the next build once its
 * owner is no longer the process that wrote it (by number and start time), never while its owner cannot be read.
 * Each case runs the adapter in processes of its own, which is the only way two builds can be made at once.
 */

const HERE: string = import.meta.dir;
const ADAPTER = `${HERE}/_acp-product-build-folder.adapter.ts`;
const BUILD_ADAPTER = `${HERE}/_acp-product-build.adapter.ts`;
/** A zone no machine of ours sits in: a run there reads a live process's start as other text than a run here. */
const OTHER_ZONE = "Pacific/Kiritimati";
const RUNTIME: string = Bun.argv[0] ?? "bun";
/** The folder is claimed, said on a line, and the process then waits for its input to close. */
function claimsIn(root: string | undefined): string {
  return `
import { claimBuildFolder } from "${ADAPTER}";
console.log(await claimBuildFolder(${JSON.stringify(root)}));
for await (const ignored of Bun.stdin.stream()) {}
`;
}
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
afterAll(endOwned);

/** A process that claims its folder and ends at once, so its folder is left to vanish while others sweep. */
const CLAIMS_AND_ENDS = `
import { claimBuildFolder } from "${ADAPTER}";
await claimBuildFolder();
`;
const BUILDER_COUNT = 2;
const SWEEPER_COUNT = 6;
const CLAIMS_EACH = 15;
const NO_FILE = "/tmp/seatd-acp-no-such-pipe";

interface Claimer {
  readonly process: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly folder: string;
}

function exists(path: string): boolean {
  return Bun.spawnSync(["test", "-e", path]).success;
}

/** The first line a stream says. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let said = "";
  for await (const chunk of stream) {
    said += decoder.decode(chunk, { stream: true });
    if (said.includes("\n")) {
      break;
    }
  }
  return said.split("\n")[0] ?? "";
}

function run(
  source: string,
  env: Readonly<Record<string, string>> = {},
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const child = Bun.spawn({
    cmd: [RUNTIME, "-e", source],
    env: { ...Bun.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  ownChild(child);
  return child;
}

/** A process that claims its folder in `root` (the default place when none is given) with `env` added to its own. */
async function claimer(root?: string, env: Readonly<Record<string, string>> = {}): Promise<Claimer> {
  const child = run(claimsIn(root), env);
  return { process: child, folder: await firstLine(child.stdout) };
}

async function stopped(claimed: Claimer): Promise<number> {
  claimed.process.stdin.end();
  return await claimed.process.exited;
}

/** The start as the adapter records it: read in UTC and the C locale. */
function startOf(pid: number): string {
  const looked = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: {
      ...Bun.env,
      ...Object.fromEntries([
        ["TZ", "UTC"],
        ["LC_ALL", "C"],
      ]),
    },
    stdout: "pipe",
    stderr: "ignore",
  });
  return looked.stdout.toString().trim();
}

/** A folder as an earlier process left it, named as the adapter names its own, with the owner record it holds. */
async function leftFolder(name: string, owner: string | undefined): Promise<string> {
  const folder = `/tmp/${PREFIX}left-${name}-${crypto.randomUUID()}`;
  await Bun.$`mkdir -p ${folder}`.quiet();
  if (owner !== undefined) {
    await Bun.write(`${folder}/owner`, owner);
  }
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

test("a folder whose owner is gone is removed by the next build, and one whose owner is there (in any time zone) or cannot be read is not", async () => {
  const dead = owning(Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" }));
  const deadStart = startOf(dead.pid);
  dead.kill("SIGKILL");
  await dead.exited;
  const ownerGone = await leftFolder("gone", `${dead.pid} ${deadStart}`);
  const reusedNumber = await leftFolder("reused", `${process.pid} Thu Jan  1 00:00:00 1970`);
  const ownerThere = await leftFolder("there", `${process.pid} ${startOf(process.pid)}`);
  const noRecord = await leftFolder("unrecorded", undefined);
  const garbled = await leftFolder("garbled", "not an owner");
  const elsewhere = await claimer(undefined, Object.fromEntries([["TZ", OTHER_ZONE]]));
  const next = await claimer();
  try {
    expect([ownerGone, reusedNumber].map(exists)).toEqual([false, false]);
    expect([ownerThere, noRecord, garbled, elsewhere.folder].map(exists)).toEqual([true, true, true, true]);
  } finally {
    await stopped(next);
    await Bun.$`rm -rf ${ownerThere} ${noRecord} ${garbled}`.quiet();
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

async function madeFolder(): Promise<string> {
  return (await Bun.$`mktemp -d /tmp/acpt.XXXXXX`.quiet().text()).trim();
}

/** A folder holding only the named programs, as a `PATH` that lacks every other. */
async function pathWith(...programs: readonly string[]): Promise<string> {
  const bin = await madeFolder();
  for (const program of programs) {
    const found = Bun.which(program);
    if (found === null) {
      throw new Error(`${program} is not on this machine's PATH`);
    }
    await Bun.$`ln -s ${found} ${bin}/${program}`.quiet();
  }
  return bin;
}

/** A folder another run left in `root`, whose owner record is there but cannot be read as a file. */
async function unreadableOwner(root: string): Promise<void> {
  await Bun.$`mkdir -p ${root}/${PREFIX}left-unreadable-${crypto.randomUUID()}/owner`.quiet();
}

interface Claimed {
  readonly isInRoot: boolean;
  readonly code: number;
  readonly said: readonly string[];
}

/** One claim made in `root` by a process started with `path` for its `PATH`, and the lines it said on stderr. */
async function claimedWith(root: string, path: string): Promise<Claimed> {
  const claimed = await claimer(root, Object.fromEntries([["PATH", path]]));
  claimed.process.stdin.end();
  const [text, code] = await Promise.all([
    new Response(claimed.process.stderr).text(),
    claimed.process.exited,
  ]);
  return {
    isInRoot: claimed.folder.startsWith(`${root}/${PREFIX}`),
    code,
    said: text.split("\n").filter((line) => line.length > 0),
  };
}

/** Runs `claim` with a root and a `PATH` folder of its own, and removes both after. */
async function inTrouble(
  programs: readonly string[],
  claim: (root: string, path: string) => Promise<void>,
): Promise<void> {
  const root = await madeFolder();
  const bin = await pathWith(...programs);
  try {
    await claim(root, bin);
  } finally {
    await Bun.$`rm -rf ${root} ${bin}`.quiet();
  }
}

test("a helper that cannot start is said once on stderr, and the claim still succeeds", async () => {
  await inTrouble(["ps", "rm"], async (root, path) => {
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(1);
    expect(claimed.said[0]).toContain("helper that removes");
  });
});

test("a start that cannot be read is said once on stderr, and the claim still succeeds", async () => {
  await inTrouble(["sh", "cat", "rm"], async (root, path) => {
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(1);
    expect(claimed.said[0]).toContain("start of process");
  });
});

test("owners that cannot be read are said once on stderr, and the claim still succeeds", async () => {
  await inTrouble(["ps", "sh", "cat", "rm"], async (root, path) => {
    await unreadableOwner(root);
    await unreadableOwner(root);
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(1);
    expect(claimed.said[0]).toContain("owner of");
  });
});

test("a trouble of one kind said does not hide one of another kind", async () => {
  await inTrouble(["ps", "rm"], async (root, path) => {
    await unreadableOwner(root);
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(2);
    expect(claimed.said.filter((line) => line.includes("helper that removes"))).toHaveLength(1);
    expect(claimed.said.filter((line) => line.includes("owner of"))).toHaveLength(1);
  });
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
    ownChild(child);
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
