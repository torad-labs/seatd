import { expect, test } from "bun:test";
import { APPLETS } from "./_build-files.ts";
import { RUNNING_BUN_ENV, runToEnd, setUp, setUpGit, withTree } from "./_temp-tree.ts";
import { mappingOf, sequenceOf } from "./ci-shards-matrix.ts";
import { rewriteReleaseNotesLinks } from "./downloads/release-notes-links.ts";
import { withFolderFirstOnPath } from "./environment.ts";
import { VERSION_PLACES } from "./version-places.ts";

/*
 * The release workflow's own checks, run as the workflow runs them: each test takes a step's script out of
 * release.yml and runs it in a small tree. A tag is refused while any manifest names another version, and an archive
 * is refused while any applet is missing from it. Only the edges are stand-ins: GitHub's `gh`, and the build and the
 * product check, which would compile and start the programs.
 */

const REPOSITORY = Bun.fileURLToPath(new URL("..", import.meta.url));
const VERSION = "1.2.3";
const OTHER_VERSION = "1.2.2";
const COMMIT = "0000000000000000000000000000000000000000";
const SHORT_SHA_LENGTH = 7;
const REFUSED = 1;
const MANIFESTS = VERSION_PLACES.map(({ path }) => path).filter((path) => path.endsWith("/package.json"));
const CARGO = "packages/screen-engine/native/Cargo.toml";
const PROGRAM = "#!/bin/sh\nexit 0\n";

/** The script of release.yml's step `name` in `job`. */
async function stepScript(job: string, name: string): Promise<string> {
  const workflow = mappingOf(
    Bun.YAML.parse(await Bun.file(`${REPOSITORY}.github/workflows/release.yml`).text()),
  );
  const steps = sequenceOf(mappingOf(mappingOf(workflow.jobs)[job]).steps).map(mappingOf);
  const script = steps.find((step) => step.name === name)?.run;
  if (typeof script !== "string") {
    throw new Error(`release.yml has no step "${name}" with a script in its job ${job}`);
  }
  return script;
}

/** Runs the check of the tag v1.2.3 in a tree whose manifests all name 1.2.3, except `stale`. */
async function tagCheck(stale?: string): Promise<{ readonly exit: number; readonly stderr: string }> {
  const manifests = MANIFESTS.map((path): [string, string] => {
    let version = VERSION;
    if (path === stale) {
      version = OTHER_VERSION;
    }
    return [path, `{\n  "name": "app",\n  "version": "${version}"\n}\n`];
  });
  const files = {
    ...Object.fromEntries(manifests),
    [CARGO]: `[package]\nname = "seatd_screen"\nversion = "${VERSION}"\n`,
    // No release of this version is published yet.
    "bin/gh": "#!/bin/sh\nexit 1\n",
  };
  const script = await stepScript("prepare", "Verify version, main ancestry, and non-existing release");
  return await withTree(files, async (tree) => {
    await setUp(["chmod", "+x", "bin/gh"], { cwd: tree });
    await setUpGit(tree, "init", "-q");
    await setUpGit(tree, "commit", "-q", "--allow-empty", "-m", "release");
    await setUpGit(tree, "update-ref", "refs/remotes/origin/main", "HEAD");
    const head = (await setUpGit(tree, "rev-parse", "HEAD")).trim();
    const env = {
      ...withFolderFirstOnPath(RUNNING_BUN_ENV, `${tree}/bin`),
      ...Object.fromEntries([
        ["REF_NAME", `v${VERSION}`],
        ["GITHUB_SHA", head],
        ["GITHUB_REPOSITORY", "owner/seatd"],
        ["GITHUB_OUTPUT", `${tree}/output`],
      ]),
    };
    return await runToEnd(["bash", "-c", script], { cwd: tree, env });
  });
}

/** The build, standing in for scripts/build-pinned.sh: it packs both archives, every applet but OMIT linked to seatd. */
const BUILD = `#!/usr/bin/env bash
set -euo pipefail
full=$2 slim=$4 out=$PWD/dist/rig-archive
mkdir -p "$out" "stage/$full"
cp program "stage/$full/seatd"
cp program stage/seatd-pipe
touch "stage/$full/libseatd_screen.so" "stage/$full/LICENSE" "stage/$full/THIRD_PARTY_NOTICES.md"
touch stage/LICENSE stage/THIRD_PARTY_NOTICES.md
for applet in ${APPLETS.join(" ")}; do
  if [ "$applet" != "$OMIT" ]; then ln -s seatd "stage/$full/$applet"; fi
done
tar -C stage -czf "$out/$full.tar.gz" "$full"
tar -C stage -czf "$out/$slim.tar.gz" seatd-pipe LICENSE THIRD_PARTY_NOTICES.md
`;

/** Runs the archives' check on a build whose full archive lacks the link `omitted`. */
async function archiveCheck(
  omitted = "",
  build = VERSION,
  supportsBuild = true,
): Promise<{ readonly exit: number; readonly stderr: string }> {
  const bun = `.toolchain/bun-${VERSION}/bin/bun`;
  const files = {
    ".tool-versions": `bun ${VERSION}\n`,
    "scripts/bun-pin.sh": await Bun.file(`${REPOSITORY}scripts/bun-pin.sh`).text(),
    "scripts/build-pinned.sh": BUILD,
    "examples/workflows/dispatch.sh": await Bun.file(`${REPOSITORY}examples/workflows/dispatch.sh`).text(),
    program: `#!/bin/sh
if [ "$1" = build ] && [ "${supportsBuild}" = false ]; then
  echo "unknown command build" >&2
  exit 1
fi
if [ "$1" = --version ]; then
  echo "${build}"
  echo "${build} (${COMMIT.slice(0, SHORT_SHA_LENGTH)}, Bun 1.2.3)"
fi
`,
    [bun]: PROGRAM,
  };
  const script = await stepScript("build", "Build and verify release archives");
  return await withTree(files, async (tree) => {
    await setUp(["chmod", "+x", "scripts/build-pinned.sh", "program", bun], { cwd: tree });
    const env = {
      ...RUNNING_BUN_ENV,
      ...Object.fromEntries([
        ["PLATFORM", "linux-x86_64"],
        ["VERSION", VERSION],
        ["GITHUB_SHA", COMMIT],
        ["RUNNER_TEMP", tree],
        ["OMIT", omitted],
      ]),
    };
    return await runToEnd(["bash", "-c", script], { cwd: tree, env });
  });
}

/** What the GitHub step asks `gh` to create for `version` while seatd.torad.ai's latest is `latest`. */
async function githubRelease(
  version: string,
  latest: string,
  releaseNotes?: string,
): Promise<{ readonly created: string; readonly notesPassed: string | undefined }> {
  const ghStub = [
    "#!/bin/sh",
    '[ "$2" = view ] && exit 1',
    'printf "%s\\n" "$@" > created',
    'prev=""',
    'for arg in "$@"; do',
    '  if [ "$prev" = "--notes-file" ]; then cp "$arg" notes-passed; fi',
    '  prev="$arg"',
    "done",
    "",
  ].join("\n");
  const files: Record<string, string> = {
    "bin/gh": ghStub,
    "bin/curl": `#!/bin/sh\nprintf 'https://seatd.torad.ai/releases/tag/v${latest}'\n`,
    "scripts/downloads/release-notes.ts": await Bun.file(
      `${REPOSITORY}scripts/downloads/release-notes.ts`,
    ).text(),
    "scripts/downloads/release-notes-links.ts": await Bun.file(
      `${REPOSITORY}scripts/downloads/release-notes-links.ts`,
    ).text(),
    ...(releaseNotes !== undefined && { [`docs/releases/${version}.md`]: releaseNotes }),
  };
  const script = await stepScript("publish", "Create GitHub release");
  return await withTree(files, async (tree) => {
    await setUp(["chmod", "+x", "bin/gh", "bin/curl"], { cwd: tree });
    const env = {
      ...withFolderFirstOnPath(RUNNING_BUN_ENV, `${tree}/bin`),
      ...Object.fromEntries([
        ["VERSION", version],
        ["GITHUB_REPOSITORY", "owner/seatd"],
        ["RUNNER_TEMP", tree],
      ]),
    };
    await setUp(["bash", "-c", script], { cwd: tree, env });
    const created = await Bun.file(`${tree}/created`).text();
    const notesFile = Bun.file(`${tree}/notes-passed`);
    let notesPassed: string | undefined;
    if (await notesFile.exists()) {
      notesPassed = await notesFile.text();
    }
    return { created, notesPassed };
  });
}

test("GitHub's latest release is the one seatd.torad.ai offers", async () => {
  const { created: newest, notesPassed: missingNotes } = await githubRelease(VERSION, VERSION);
  expect(newest).toContain("--latest\n");
  expect(newest).not.toContain("--prerelease");
  expect(newest).not.toContain("--notes-file");
  expect(missingNotes).toBeUndefined();
  const { created: older } = await githubRelease(OTHER_VERSION, VERSION);
  expect(older).toContain("--latest=false\n");
  expect(older).not.toContain("--prerelease");
  const { created: candidate } = await githubRelease("2.0.0-rc.1", VERSION);
  expect(candidate).toContain("--latest=false\n");
  expect(candidate).toContain("--prerelease\n");
});

test("release notes in docs/releases are prepended with relative links rewritten to tag URLs", async () => {
  const rawNotes = [
    "# Seatd 1.2.3",
    "",
    "Read the [deployment guide](../deployment.md), the [console](../program-console.md#graph),",
    "the [0.5.0 notes](0.5.0.md), [living-organism](../../examples/programs/living-organism.ts),",
    "[known limitations](#known-limitations), [downloads](https://seatd.torad.ai/releases),",
    "and keep `[inline](../deployment.md)` as literal code.",
    "",
    "```md",
    "See [an example link inside a code block](../deployment.md) left as literal text.",
    "```",
    "",
  ].join("\n");
  const { created, notesPassed } = await githubRelease(VERSION, VERSION, rawNotes);
  expect(created).toContain("--notes-file\n");
  expect(created).toContain("--generate-notes\n");
  expect(notesPassed).toBe(
    rewriteReleaseNotesLinks(rawNotes, {
      sourcePath: `docs/releases/${VERSION}.md`,
      repository: "owner/seatd",
      tag: `v${VERSION}`,
    }),
  );
  expect(notesPassed).toContain("](https://github.com/owner/seatd/blob/v1.2.3/docs/deployment.md)");
  expect(notesPassed).toContain(
    "](https://github.com/owner/seatd/blob/v1.2.3/docs/program-console.md#graph)",
  );
  expect(notesPassed).toContain("](https://github.com/owner/seatd/blob/v1.2.3/docs/releases/0.5.0.md)");
  expect(notesPassed).toContain(
    "](https://github.com/owner/seatd/blob/v1.2.3/examples/programs/living-organism.ts)",
  );
  expect(notesPassed).toContain("](#known-limitations)");
  expect(notesPassed).toContain("](https://seatd.torad.ai/releases)");
  expect(notesPassed).toContain("`[inline](../deployment.md)`");
  expect(notesPassed).toContain(
    "See [an example link inside a code block](../deployment.md) left as literal text.",
  );
});

test("a tag is released only when every app's manifest names its version", async () => {
  expect(await tagCheck()).toMatchObject({ exit: 0, stderr: "" });
  for (const manifest of MANIFESTS) {
    expect(await tagCheck(manifest), manifest).toMatchObject({
      exit: REFUSED,
      stderr: `release: ${manifest} has version ${OTHER_VERSION}, expected ${VERSION}\n`,
    });
  }
});

test("the full archive is released only when every applet is a link to seatd", async () => {
  expect(await archiveCheck()).toMatchObject({ exit: 0, stderr: "" });
  for (const applet of APPLETS) {
    expect(await archiveCheck(applet), applet).toMatchObject({
      exit: REFUSED,
      stderr: `release: ${applet} must be a relative symlink to seatd\n`,
    });
  }
});

test("the release rejects a packaged CLI that cannot build the README example", async () => {
  const result = await archiveCheck("", VERSION, false);
  expect(result.exit).toBe(REFUSED);
  expect(result.stderr).toContain("unknown command build");
});

test("a stale launcher inside a correctly named archive fails publication", async () => {
  const result = await archiveCheck("", OTHER_VERSION);
  expect(result.exit).toBe(REFUSED);
  expect(result.stderr).toContain("unexpected build");
});
