import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "../packages/host/src/_platform-tests.ts";
import { SEATED_PLATFORMS } from "../packages/host/src/host-platform.ts";
import { LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { APPLETS, serviceFilesOf } from "./_build-files.ts";
import { RUNNING_BUN_ENV } from "./_temp-tree.ts";

/**
 * The single-file build, run for real into a folder under /tmp, then its output run. The build is the real
 * `scripts/build.ts` and the compilers are the real `bun build --compile`; nothing is stood in. A program the test
 * compiles itself stands for the daemon where the daemon would need a seat, and so a systemd scope, to open the
 * screen library: it opens it the same way, through `RioScreen`, from the folder its executable is in.
 */

const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const BUILD_TIMEOUT_MS = 120_000;
const VERSION_LINE = /^seatd \d+\.\d+\.\d+/u;
const BUILD_SCRIPT = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
const SCREEN_ENGINE_SOURCE = Bun.fileURLToPath(
  new URL("../packages/screen-engine/src/rio-screen.ts", import.meta.url),
);
const RELEASE_NOTICES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];
const USAGE_EXIT = 64;
const EXPECTED_FILES: string[] = [
  LIBRARY_FILE_NAME,
  "seatd",
  ...APPLETS,
  ...serviceFilesOf(process.platform),
].sort();
const START_BOUND_MS = 10_000;
const START_POLL_MS = 50;

const root = `/tmp/seatd-build-${crypto.randomUUID()}`;
const out = `${root}/out`;

/**
 * This process's environment, the Bun running the tests first on its PATH, for the compilers, which need a PATH and a
 * HOME. Programs under test get their own.
 */
const HOST_ENV: Record<string, string> = Object.fromEntries(
  Object.entries(RUNNING_BUN_ENV).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command to its end. The environment is exactly `env`: a program under test never sees this one. */
const run = async (command: readonly string[], env: Record<string, string>): Promise<Run> => {
  const child = Bun.spawn([...command], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

const listFolder = (folder: string): string[] =>
  [...new Bun.Glob("*").scanSync({ cwd: folder, dot: true, onlyFiles: false })].sort();

beforeAll(async () => {
  const built = await run(["bun", BUILD_SCRIPT, "--out", out], HOST_ENV);
  if (built.exitCode !== 0) {
    throw new Error(`the build failed with ${built.exitCode}: ${built.stdout}${built.stderr}`);
  }
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", root]).exited;
});

describe("the single-file build", () => {
  test("leaves the daemon, holder, commands, gateway, coordinator, screen library and service files together", () => {
    expect(listFolder(out)).toEqual(EXPECTED_FILES);
  });

  test("compiles one multi-call seatd binary and links the applet names to it", async () => {
    expect((await run(["test", "!", "-L", `${out}/seatd`], HOST_ENV)).exitCode).toBe(0);
    for (const applet of APPLETS) {
      const target = await run(["readlink", `${out}/${applet}`], HOST_ENV);
      expect(target.exitCode).toBe(0);
      expect(target.stdout.trim()).toBe("seatd");
    }
  });

  test("workflow relays the installed client's streams and exit status for invalid plans", async () => {
    const path = `${root}/bad plan $literal.json`;
    await Bun.write(path, "{}");
    const args = ["check", path];
    const direct = await run([`${out}/seatd-workflows`, "client", ...args], {});
    expect(direct.exitCode).not.toBe(0);
    expect(direct.stdout + direct.stderr).not.toBe("");
    expect(await run([`${out}/seatd`, "workflows", "client", ...args], {})).toEqual(direct);
    expect(await run([`${out}/seatd`, "workflow", ...args], {})).toEqual(direct);
  });

  test("builds commands that run with no environment at all, by symlink name and by subcommand", async () => {
    const version = await run([`${out}/seatd`, "version"], {});

    expect(version.exitCode).toBe(0);
    expect(version.stdout).toMatch(VERSION_LINE);
    const webHelp = await run([`${out}/seatd-web`, "help"], {});
    expect(webHelp.exitCode).toBe(0);
    expect(webHelp.stdout).toContain("seatd-web link");
    const subcommandWebHelp = await run([`${out}/seatd`, "web", "help"], {});
    expect(subcommandWebHelp.exitCode).toBe(0);
    expect(subcommandWebHelp.stdout).toContain("seatd-web link");
    const subcommandPipeHelp = await run([`${out}/seatd`, "pipe", "--help"], {});
    expect(subcommandPipeHelp.exitCode).toBe(0);
    expect(subcommandPipeHelp.stderr).toContain("usage: seatd-pipe");
    const holderHelp = await run([`${out}/seatd`, "holder", "--help"], {});
    expect(holderHelp.exitCode).toBe(0);
    expect(holderHelp.stdout).toContain("usage: seatd-holder");
    const holderRefused = await run([`${out}/seatd`, "holder", "unexpected"], {});
    expect(holderRefused.exitCode).toBe(USAGE_EXIT);
  });
});

/**
 * The compiled holder and daemon started from a clean environment, as their units start them, and `seatd doctor` run
 * until it passes or the start bound ends; both are stopped before it returns.
 */
const doctorOfCleanStart = async (): Promise<Run> => {
  const state = `${root}/state`;
  // Environment names are the shell's, so they are entries rather than object keys.
  const env = Object.fromEntries([
    ["HOME", root],
    ["TORAD_FLEET_ROOT", state],
    ["PATH", "/usr/bin:/bin"],
    // The test owns the holder child, as the installed service does. The daemon must never start a
    // detached holder that outlives this fixture when its temporary state folder is removed.
    ["INVOCATION_ID", "seatd-build-integration"],
  ]);
  const holder = Bun.spawn([`${out}/seatd-holder`], { env, cwd: root, stdout: "ignore", stderr: "ignore" });
  let daemon: Bun.Subprocess | undefined;
  try {
    daemon = Bun.spawn([`${out}/seatd-daemon`], { env, cwd: root, stdout: "ignore", stderr: "ignore" });
    const givenUpAt = performance.now() + START_BOUND_MS;
    let doctor = await run([`${out}/seatd`, "doctor"], env);
    while (doctor.exitCode !== 0 && performance.now() < givenUpAt) {
      await Bun.sleep(START_POLL_MS);
      doctor = await run([`${out}/seatd`, "doctor"], env);
    }
    return doctor;
  } finally {
    if (daemon !== undefined) {
      daemon.kill("SIGTERM");
      await daemon.exited;
    }
    holder.kill("SIGTERM");
    await holder.exited;
  }
};

describe("the single-file build's daemon", () => {
  // A daemon starts only where a seat can (SEATED_PLATFORMS, .dev/plans/macos-support, milestone 08, class C).
  testsOn(SEATED_PLATFORMS, () => {
    test("builds a daemon that starts from a clean environment and answers seatd doctor", async () => {
      const doctor = await doctorOfCleanStart();
      // ASCII marks: a clean environment names no locale. No agent is on its PATH, and no warning is counted.
      expect(doctor.stdout).toEndWith("\n+ all 10 checks passed\n");
      expect(doctor.exitCode).toBe(0);
    });
  });
});

test("compiled seatd-pipe answers its help without a caller environment, including when dereferenced alone", async () => {
  const help = await run([`${out}/seatd-pipe`, "--help"], {});
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toBe("");
  expect(help.stderr).toBe(
    "usage: seatd-pipe [--name NAME] [--program WORD] [--group GROUP] [--kind interactive|worker] [--ephemeral] [--tag KEY=VALUE]... [--root PATH] [--record DIR] [--events NEW_DIR | --stream-v2 NEW_DIR | --managed-v2 NEW_DIR [--record-program]] [--adapter NAME | --pipe-profile FILE] [--translator NAME] [--harness-map FILE] [--extra-settings PATH]... [--agy-reads=session|off] [--] COMMAND [ARGUMENT ...] | seatd-pipe --terminal [--root PATH] [--group GROUP] -- COMMAND [ARGUMENT ...] | seatd-pipe --subscribe DIR | seatd-pipe --read-v2 DIR [--after SEQ | --range FROM:TO | --snapshot [SEQ]] [--translator NAME] | seatd-pipe --sources-v2 | seatd-pipe --recover-v2 DIR | seatd-pipe adapter test PROFILE RECORDING | seatd-pipe adapter build ADAPTER.ts OUT.js | seatd-pipe translator test PROFILE RECORDING | seatd-pipe --version|-V | seatd-pipe --check [HARNESS|AGENT] [--json] [--keep DIR] [--root DIR] | seatd-pipe --check --status [--json] [--root DIR] | seatd-pipe --check --answer KEPT_RUN [--json] [--root DIR]\n",
  );
  const isolated = `${root}/multicall-pipe-alone`;
  await Bun.write(`${isolated}/seatd-pipe`, Bun.file(`${out}/seatd`));
  await Bun.spawn(["chmod", "0755", `${isolated}/seatd-pipe`]).exited;
  const version = await run([`${isolated}/seatd-pipe`, "--version"], {});
  expect(version.exitCode).toBe(0);
  expect(version.stdout.trim()).not.toBe("");
});

test("a subset archive contains only this build’s artifacts and the notices, even beside an earlier executable", async () => {
  const folder = `${root}/archives`;
  const stale = `${folder}/seatd-holder`;
  await Bun.write(stale, "an executable from an earlier build");
  const built = await run(
    ["bun", BUILD_SCRIPT, "--out", folder, "--archive", "seatd-subset", "seatd"],
    HOST_ENV,
  );
  expect(built.exitCode).toBe(0);
  const archive = await run(["tar", "-tzf", `${folder}/seatd-subset.tar.gz`], HOST_ENV);
  expect(archive.exitCode).toBe(0);
  const members = archive.stdout
    .trim()
    .split("\n")
    .sort((left, right) => left.localeCompare(right));
  expect(members).toEqual(
    ["", ...RELEASE_NOTICES, "seatd", LIBRARY_FILE_NAME, ...serviceFilesOf(process.platform)]
      .map((name) => `seatd-subset/${name}`)
      .sort((left, right) => left.localeCompare(right)),
  );
  expect(await Bun.file(stale).text()).toBe("an executable from an earlier build");
  expect(listFolder(folder)).toEqual(["seatd-holder", "seatd-subset.tar.gz", "seatd-subset.tar.gz.sha256"]);
});

test("refuses an invalid archive name before compiling or creating an output folder", async () => {
  const folder = `${root}/refused-archive`;
  const refused = await run(
    ["bun", BUILD_SCRIPT, "--out", folder, "--archive", "seatd release", "seatd"],
    HOST_ENV,
  );
  expect(refused.exitCode).toBe(2);
  expect(refused.stdout).toBe("");
  expect((await run(["test", "-e", folder], HOST_ENV)).exitCode).toBe(1);
});

describe("a build on a host with no git", () => {
  test("still builds, and the program reports no commit", async () => {
    const folder = `${root}/no-git`;
    // A PATH holding bun and the two tools the build moves files with, and no git.
    const tools = `${root}/no-git-tools`;
    await Bun.spawn(["mkdir", "-p", tools]).exited;
    for (const [name, target] of [
      ["bun", process.execPath],
      ["mv", "/bin/mv"],
      ["rm", "/bin/rm"],
    ]) {
      await Bun.spawn(["ln", "-sf", target ?? "", `${tools}/${name}`]).exited;
    }

    const built = await run(["bun", BUILD_SCRIPT, "--out", folder, "seatd"], {
      ...HOST_ENV,
      ...Object.fromEntries([["PATH", tools]]),
    });
    const version = await run([`${folder}/seatd`, "version", "--json", "--root", `${root}/nowhere`], {});

    expect(built.exitCode).toBe(0);
    expect(JSON.parse(version.stdout).result.commit).toBe(null);
  });
});

describe("the programs a build is given", () => {
  test("refuses a name the build does not make, naming the programs it makes, and builds nothing", async () => {
    const folder = `${root}/refused`;

    const refused = await run(["bun", BUILD_SCRIPT, "--out", folder, "seatd", "seatd-nothing"], HOST_ENV);

    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("programs: seatd-daemon seatd-holder");
    expect(await Bun.file(`${folder}/seatd`).exists()).toBe(false);
  });
});

describe("a compiled program that opens the screen library", () => {
  /** Compiles a program that opens a screen, as the daemon does for a seat, into `folder`. */
  const compileScreenProgram = async (folder: string): Promise<string> => {
    const source = `${folder}.source/open-screen.ts`;
    await Bun.write(
      source,
      [
        `import { RioScreen } from ${JSON.stringify(SCREEN_ENGINE_SOURCE)};`,
        "using screen = new RioScreen({ cols: 24, rows: 2 });",
        'screen.feed(new TextEncoder().encode("library-opened"));',
        "console.log(screen.frame());",
        "",
      ].join("\n"),
    );
    const program = `${folder}/open-screen`;
    const compiled = await run(["bun", "build", "--compile", source, "--outfile", program], HOST_ENV);
    if (compiled.exitCode !== 0) {
      throw new Error(
        `compiling the screen program failed with ${compiled.exitCode}: ${compiled.stdout}${compiled.stderr}`,
      );
    }
    return program;
  };

  test("finds the library the build put beside the executables, with no variable set", async () => {
    const folder = `${root}/beside`;
    await Bun.write(`${folder}/${LIBRARY_FILE_NAME}`, Bun.file(`${out}/${LIBRARY_FILE_NAME}`));
    const program = await compileScreenProgram(folder);

    const opened = await run([program], {});

    expect(opened.stderr).toBe("");
    expect(opened.stdout).toContain("library-opened");
    expect(opened.exitCode).toBe(0);
  });

  test("with no library beside it, fails naming the folder it looked in and no source tree", async () => {
    const folder = `${root}/alone`;
    const program = await compileScreenProgram(folder);

    const failed = await run([program], {});

    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain(`${folder}/${LIBRARY_FILE_NAME}`);
    expect(failed.stderr).not.toContain("$bunfs/native");
  });
});
