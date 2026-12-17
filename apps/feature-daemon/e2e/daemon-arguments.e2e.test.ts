import { afterEach, expect, test } from "bun:test";

/*
 * The daemon's entry takes no arguments: `seatd-daemon --help` answers what configures it, `--version` which build it
 * is, and any other word is refused, and none of them starts a daemon or writes anything to a root. On November 19,
 * 2026 `seatd-daemon --help`, run to read its usage, started a daemon on the default root and left a database there.
 */

const ENTRY = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const USAGE_EXIT = 64;
const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await Bun.spawn(["rm", "-rf", "--", folder]).exited;
  }
});

/** A new folder under /tmp, made as the other e2e worlds make theirs (node:fs is the host-files adapters' alone). */
async function newFolder(): Promise<string> {
  const made = Bun.spawn(["mktemp", "-d", "/tmp/seatd-daemon-arguments-XXXXXX"], { stdout: "pipe" });
  const folder = (await new Response(made.stdout).text()).trim();
  await made.exited;
  return folder;
}

/** Which of the folders a daemon writes, its root and its state, are in `home`. */
async function daemonFoldersIn(home: string): Promise<string[]> {
  const names: string[] = [];
  for await (const name of new Bun.Glob("*").scan({ cwd: home, onlyFiles: false, dot: true })) {
    if (name === "root" || name === "state") {
      names.push(name);
    }
  }
  return names;
}

/**
 * Runs the entry with `words`, in a home and a root of its own, and returns what it said and which of the folders a
 * daemon writes, its root and its state, it left (bun's own cache in the home is no daemon's).
 */
async function runEntry(
  words: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string; left: string[] }> {
  const home = await newFolder();
  folders.push(home);
  const child = Bun.spawn([process.execPath, ENTRY, ...words], {
    cwd: home,
    env: Object.fromEntries([
      ["PATH", Bun.env.PATH ?? ""],
      ["HOME", home],
      ["XDG_STATE_HOME", `${home}/state`],
      ["SEATD_ROOT", `${home}/root`],
    ]),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return {
    code,
    stdout,
    stderr,
    left: await daemonFoldersIn(home),
  };
}

test("--help prints what configures the daemon, exits 0, and starts nothing", async () => {
  const run = await runEntry(["--help"]);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("usage: seatd-daemon");
  expect(run.stdout).toContain("SEATD_ROOT");
  expect(run.left).toEqual([]);
});

test("-h is --help", async () => {
  const run = await runEntry(["-h"]);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("usage: seatd-daemon");
  expect(run.left).toEqual([]);
});

test("a word it does not take is refused with 64, named, and starts nothing", async () => {
  const run = await runEntry(["--root", "/somewhere"]);
  expect(run.code).toBe(USAGE_EXIT);
  expect(run.stderr).toContain('takes no arguments, and was given ["--root","/somewhere"]');
  expect(run.stdout).toBe("");
  expect(run.left).toEqual([]);
});

test("--version prints which build it is, exits 0, and starts nothing", async () => {
  const run = await runEntry(["--version"]);
  expect(run).toEqual({ code: 0, stdout: `from source (Bun ${Bun.version})\n`, stderr: "", left: [] });
});
