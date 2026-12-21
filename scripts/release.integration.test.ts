import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  environmentOf,
  PLATFORMS,
  prepackArchives,
  RELEASED_VERSION,
  removePrepackedArchives,
  runnerSetting,
  withReleaseTree,
} from "./_release-fixtures.ts";
import { runToEnd, setUp, withTree } from "./_temp-tree.ts";

/**
 * This file's own limit for a case, not the suite's 30 s: a case runs real processes (the heaviest, four lanes, about 250
 * starts of git, tar and the scripts' own steps), 8 to 11 s on a hosted macOS runner. One was cut off there at the suite's
 * 30 s with four cases running together, so how long it needed is not known; 120 s is four times that limit. Nothing here
 * waits on a clock; the limit only tells a hang from honest work.
 */
const RELEASE_CASE_TIMEOUT_MS = 120_000;

setDefaultTimeout(RELEASE_CASE_TIMEOUT_MS);

// Every lane of every test packs the same archives; they are packed once here, so that no test's own time holds it.
beforeAll(prepackArchives);
afterAll(removePrepackedArchives);

const PINNED_BUILD = Bun.fileURLToPath(new URL("build-pinned.sh", import.meta.url));
const USAGE_REFUSED = 64;
const RUNNER_UNAVAILABLE = 75;
const RELEASE_SHORT_LENGTH = 7;
const DOCKER_BUILD_ARGS =
  /^--platform linux\/arm64 --build-arg BUN_VERSION=1\.4\.5 --tag seatd-check:[0-9a-f]{12}-bun1\.4\.5-arm64 scripts\/check-machine\n$/u;
const DOCKER_RUN_ARGS =
  /^--rm --pull=never --platform linux\/arm64 --cpus 4 --memory 8g --user \d+:\d+ --env HOME=\/tmp --volume .+:\/w --workdir \/w seatd-check:[0-9a-f]{12}-bun1\.4\.5-arm64\n$/u;

function byName(a: string, b: string): number {
  return a.localeCompare(b);
}

test("both pinned Intel build spellings refuse the same non-Mac host; unknown targets are refused as options", async () => {
  await withTree(
    {
      "edge/uname": "#!/bin/sh\ncase $1 in -s) printf 'Linux\\n';; -m) printf 'x86_64\\n';; esac\n",
    },
    async (tree) => {
      const env = environmentOf(tree);
      const options = { cwd: tree, env };
      await setUp(["chmod", "+x", "edge/uname"], options);
      const canonical = await runToEnd(["bash", PINNED_BUILD, "--arch", "darwin-x86_64"], options);
      const alias = await runToEnd(["bash", PINNED_BUILD, "--arch", "darwin-x64"], options);
      expect(canonical.exit).toBe(USAGE_REFUSED);
      expect(canonical.stderr).toContain("darwin-x86_64 needs a macOS host");
      expect(alias).toEqual(canonical);

      const unknown = await runToEnd(["bash", PINNED_BUILD, "--arch", "darwin-i386"], options);
      expect(unknown.exit).toBe(USAGE_REFUSED);
      expect(unknown.stderr).toContain("not 'darwin-i386'");
    },
  );
});

test("dry-run exports the requested commit once, returns four full and slim archives and one manifest, and never contacts GitHub", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    options.env.EXPORT_STATUS = "1";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(0);
    expect(run.stdout + run.stderr).toContain("HIT\tfixture-marker\tselected");
    expect(await Bun.file(`${tree}/scratch/exports`).text()).toBe("called\n");
    expect(await Bun.file(`${tree}/scratch/gh`).exists()).toBe(false);
    expect(await Bun.file(`${tree}/scratch/docker-build`).text()).toMatch(DOCKER_BUILD_ARGS);
    expect(await Bun.file(`${tree}/scratch/docker-run`).text()).toMatch(DOCKER_RUN_ARGS);
    expect((await Bun.file(`${tree}/scratch/lanes`).text()).trim().split("\n").sort(byName)).toEqual(
      PLATFORMS.map((platform) => `${platform} ${commit}`).sort(byName),
    );
    const short = commit.slice(0, RELEASE_SHORT_LENGTH);
    const cwd = `${tree}/dist/release-${short}`;
    const archives = PLATFORMS.flatMap((platform) => [
      `seatd-${RELEASED_VERSION}-${platform}.tar.gz`,
      `seatd-pipe-${RELEASED_VERSION}-${platform}.tar.gz`,
    ]);
    const output = new Bun.Glob("*").scanSync({ cwd, dot: true, onlyFiles: false });
    expect([...output].sort(byName)).toEqual([...archives, "sha256sums.txt"].sort(byName));
    const sums = await Bun.file(`${cwd}/sha256sums.txt`).text();
    const names = sums
      .trim()
      .split("\n")
      .map((line) => line.split("  ").at(-1) ?? "");
    expect(names.sort(byName)).toEqual(archives.sort(byName));
    expect((await runToEnd(["shasum", "-a", "256", "-c", "sha256sums.txt"], { cwd })).exit).toBe(0);
    for (const platform of PLATFORMS) {
      const listed = await setUp(["tar", "-tzf", `seatd-pipe-${RELEASED_VERSION}-${platform}.tar.gz`], {
        cwd,
      });
      expect(listed.trim().split("\n").sort(byName)).toEqual([
        "LICENSE",
        "seatd-pipe",
        "THIRD_PARTY_NOTICES.md",
      ]);
      const folder = `seatd-${RELEASED_VERSION}-${platform}`;
      const full = await setUp(["tar", "-tzf", `${folder}.tar.gz`], { cwd });
      expect(
        full
          .trim()
          .split("\n")
          .every((member) => member.startsWith(`${folder}/`)),
      ).toBe(true);
    }
  });
});

for (const { mode, args, status } of [
  { mode: "strict preparation", args: [], status: "1" },
  { mode: "the dry-run", args: ["--dry-run"], status: "2" },
]) {
  test(`an export exit ${status} stops ${mode} before any lane runs`, async () => {
    await withReleaseTree(async (tree, commit, options) => {
      options.env.EXPORT_STATUS = status;
      const run = await runToEnd(["bash", "scripts/release.sh", ...args, commit], options);
      expect(run.exit).toBe(Number(status));
      expect(await Bun.file(`${tree}/scratch/lanes`).exists()).toBe(false);
      expect(await Bun.file(`${tree}/scratch/gh`).exists()).toBe(false);
    });
  });
}

test("a release whose export has no pipe version refuses before any lane runs", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    options.env.EXPORT_WITHOUT_VERSION = "1";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(1);
    expect(run.stderr).toContain("no single version");
    expect(await Bun.file(`${tree}/scratch/lanes`).exists()).toBe(false);
  });
});

// A name is the only thing the version becomes, so a version that cannot be one stops the release rather than
// reaching a lane, where a build host's own shell would decide what to do with it.
const UNUSABLE_VERSIONS: ReadonlyArray<readonly [string, string]> = [
  ["a version that cannot begin a file name", '{\n  "version": ".1.0",\n  "name": "@seatd/pipe"\n}'],
  ["two versions", '{\n  "version": "1.2.3",\n  "name": "@seatd/pipe",\n  "version": "4.5.6"\n}'],
];
for (const [what, manifest] of UNUSABLE_VERSIONS) {
  test(`a release whose export names ${what} refuses before any lane runs`, async () => {
    await withReleaseTree(async (tree, commit, options) => {
      options.env.EXPORT_MANIFEST_TEXT = manifest;
      const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
      expect(run.exit, run.stderr).toBe(1);
      expect(run.stderr).toContain("no single version");
      expect(await Bun.file(`${tree}/scratch/lanes`).exists()).toBe(false);
    });
  });
}

test("a missing runner setting refuses before export or any lane starts", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    const setting = runnerSetting("darwin-x86_64");
    delete options.env[setting];
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(USAGE_REFUSED);
    expect(run.stderr).toContain(setting);
    expect(await Bun.file(`${tree}/scratch/exports`).exists()).toBe(false);
    expect(await Bun.file(`${tree}/scratch/lanes`).exists()).toBe(false);
  });
});

test("dry-run does not send an export with a possible credential to a runner", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    options.env.EXPORT_STATUS = "1";
    options.env.EXPORT_HIT_CLASS = "gitleaks:fixture-rule";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(1);
    expect(run.stderr).toContain("possible credentials");
    expect(await Bun.file(`${tree}/scratch/lanes`).exists()).toBe(false);
  });
});

test("a full release missing the workflow applet is rejected before finalizing", async () => {
  await withReleaseTree(async (_tree, commit, options) => {
    options.env.OMIT_WORKFLOWS_LANE = "linux-x86_64";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(1);
    expect(run.stderr).toContain("seatd-workflows must be a relative symlink to seatd");
  });
});

test("a received library for the wrong architecture fails before finalizing", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    options.env.WRONG_ARCH_LANE = "linux-aarch64";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(1);
    expect(run.stderr).toContain("libseatd_screen.so");
    expect(run.stderr).toContain("not a linux-aarch64 binary");
    const cwd = `${tree}/dist/release-${commit.slice(0, RELEASE_SHORT_LENGTH)}`;
    expect((await runToEnd(["test", "-e", cwd], { cwd: tree })).exit).toBe(1);
  });
});

test("a lane that cannot start leaves no finalized directory or manifest", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    options.env.REFUSE_LANE = "darwin-x86_64";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(RUNNER_UNAVAILABLE);
    expect(run.stderr).toContain("runner unavailable");
    const cwd = `${tree}/dist/release-${commit.slice(0, RELEASE_SHORT_LENGTH)}`;
    expect((await runToEnd(["test", "-e", cwd], { cwd: tree })).exit).toBe(1);
  });
});

test("the linux-aarch64 guest refuses an export with no bun pin before building its check image", async () => {
  await withReleaseTree(async (tree, commit, options) => {
    options.env.EXPORT_WITHOUT_BUN_PIN = "1";
    const run = await runToEnd(["bash", "scripts/release.sh", "--dry-run", commit], options);
    expect(run.exit, run.stderr).toBe(USAGE_REFUSED);
    expect(run.stderr).toContain("no bun pin in ");
    expect(await Bun.file(`${tree}/scratch/docker-build`).exists()).toBe(false);
    const cwd = `${tree}/dist/release-${commit.slice(0, RELEASE_SHORT_LENGTH)}`;
    expect((await runToEnd(["test", "-e", cwd], { cwd: tree })).exit).toBe(1);
  });
});

test.each([
  { architecture: "linux/arm64", rebuilds: false },
  { architecture: "linux/amd64", rebuilds: true },
])(
  "the linux-aarch64 lane rebuilds=$rebuilds for a cached $architecture image",
  async ({ architecture, rebuilds }) => {
    await withReleaseTree(async (tree, commit, options) => {
      const exported = `${tree}/exported`;
      const pending = `${tree}/pending`;
      await setUp(["mkdir", exported, pending], options);
      await setUp(
        ["bash", "-o", "pipefail", "-c", 'git archive "$1" | tar -xf - -C "$2"', "export", commit, exported],
        options,
      );
      const platform = "linux-aarch64";
      options.env.DOCKER_IMAGE_ARCH = architecture;
      const run = await runToEnd(
        [
          "bash",
          "scripts/rig-build.sh",
          platform,
          commit,
          RELEASED_VERSION,
          exported,
          pending,
          options.env[runnerSetting(platform)] ?? "",
        ],
        options,
      );
      expect(run.exit, run.stderr).toBe(0);
      const build = Bun.file(`${tree}/scratch/docker-build`);
      const didBuild = await build.exists();
      let buildArgs = "";
      if (didBuild) {
        buildArgs = await build.text();
      }
      expect(didBuild).toBe(rebuilds);
      expect(DOCKER_BUILD_ARGS.test(buildArgs)).toBe(rebuilds);
      expect(await Bun.file(`${tree}/scratch/docker-run`).text()).toMatch(DOCKER_RUN_ARGS);
    });
  },
);
