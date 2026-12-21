import { setUp, setUpGit, withTree } from "./_temp-tree.ts";

const SCRIPTS = ["release.sh", "rig-build.sh", "pack-release.sh", "bun-pin.sh"] as const;
const PLATFORMS = ["linux-x86_64", "linux-aarch64", "darwin-arm64", "darwin-x86_64"] as const;
// The pipe app's version in the commit being released. Later commits and the working folder hold others, which no
// archive may be named by.
const RELEASED_VERSION = "3.4.5";
/** What `rig-build.sh` adds to the lane's arguments for a platform: the Intel Mac build says which architecture. */
const ARCH_ARGS: Readonly<Record<(typeof PLATFORMS)[number], readonly string[]>> = {
  "linux-x86_64": [],
  "linux-aarch64": [],
  "darwin-arm64": [],
  "darwin-x86_64": ["--arch", "darwin-x86_64"],
};
const LATER_VERSION = "9.9.9";
const DIRTY_VERSION = "8.8.8";
const PIPE_MANIFEST = "apps/pipe/package.json";
/** The folder of archives packed once for the whole file, or empty when the lanes pack their own. */
let prepacked = "";

/** The pipe app's manifest as the repository formats it, with its version a top-level field. */
function pipeManifestAt(version: string): string {
  return `${JSON.stringify({ name: "@seatd/pipe", version, private: true, dependencies: { zod: "1.0.0" } }, null, 2)}\n`;
}

function runnerSetting(platform: string): string {
  return `SEATD_RELEASE_RUNNER_${platform.toUpperCase().replaceAll("-", "_")}`;
}

function environmentOf(tree: string): Record<string, string> {
  return Object.fromEntries([
    ["PATH", `${tree}/edge:/usr/bin:/bin:/sbin`],
    ["HOME", tree],
    ["TMPDIR", `${tree}/scratch`],
    ["GIT_CONFIG_GLOBAL", "/dev/null"],
    ["GIT_CONFIG_NOSYSTEM", "1"],
    ["EXPORT_STATUS", "0"],
    ["EXPORT_HIT_CLASS", "fixture-marker"],
    ["EXPORT_WITHOUT_VERSION", ""],
    ["EXPORT_WITHOUT_BUN_PIN", ""],
    ["PREPACKED", prepacked],
    ["DOCKER_IMAGE_ARCH", ""],
    ["EXPORT_MANIFEST_TEXT", ""],
    ["REFUSE_LANE", ""],
    ["WRONG_ARCH_LANE", ""],
    ["OMIT_WORKFLOWS_LANE", ""],
    ["GIT_AUTHOR_NAME", "Private Author"],
    ["GIT_AUTHOR_EMAIL", "author@example.invalid"],
    ["GIT_COMMITTER_NAME", "Private Committer"],
    ["GIT_COMMITTER_EMAIL", "committer@example.invalid"],
    ...PLATFORMS.map((platform) => [runnerSetting(platform), `env RELEASE_EDGE=fixture runner-${platform}`]),
  ]);
}

const EXPORT = `#!/bin/bash
set -euo pipefail
printf "%s\\n" called >> "$TMPDIR/exports"
mkdir "$1"
git archive HEAD | tar -xf - -C "$1" -- .tool-versions LICENSE THIRD_PARTY_NOTICES.md scripts/bun-pin.sh scripts/check-machine/Dockerfile scripts/pack-release.sh apps/pipe/package.json selected
if [ -n "$EXPORT_WITHOUT_VERSION" ]; then
  rm "$1/apps/pipe/package.json"
fi
if [ -n "$EXPORT_WITHOUT_BUN_PIN" ]; then
  printf "%s\\n" "node 22.1.0" > "$1/.tool-versions"
fi
if [ -n "$EXPORT_MANIFEST_TEXT" ]; then
  printf "%s\\n" "$EXPORT_MANIFEST_TEXT" > "$1/apps/pipe/package.json"
fi
if [ "$EXPORT_STATUS" -eq 1 ]; then
  printf "HIT\\t%s\\tselected\\n" "$EXPORT_HIT_CLASS"
fi
exit "$EXPORT_STATUS"
`;

const DOCKER = `#!/bin/bash
set -euo pipefail
sub=$1
shift
case "$sub" in
  info) exit 0 ;;
  image)
    if [ "$1" = inspect ] && [ -n "$DOCKER_IMAGE_ARCH" ]; then
      printf "%s\\n" "$DOCKER_IMAGE_ARCH"
      exit 0
    fi
    exit 1
    ;;
  build)
    printf "%s\\n" "$*" >> "$TMPDIR/docker-build"
    exit 0
    ;;
  run)
    flags=()
    while [ "$1" != sh ]; do
      flags+=("$1")
      shift
    done
    printf "%s\\n" "\${flags[*]}" >> "$TMPDIR/docker-run"
    exec "$@"
    ;;
  *) exit 2 ;;
esac
`;

const PACK_LANE = `#!/bin/bash
set -euo pipefail
platform=$1 full=$3 slim=$4
if [ "$platform" = darwin-x86_64 ]; then
  test "$5" = --arch && test "$6" = darwin-x86_64
fi
printf "%s %s\\n" "$platform" "$2" >> "$TMPDIR/lanes"
if [ "$platform" = "$REFUSE_LANE" ]; then
  printf "%s\\n" "runner unavailable" >&2
  exit 75
fi
# Archives packed once, by the real pack-release.sh, for every lane of every test; a lane whose library is meant to
# be wrong, or one nothing was packed for, packs its own below.
if [ "$platform" != "$WRONG_ARCH_LANE" ] && [ "$platform" != "$OMIT_WORKFLOWS_LANE" ] && [ -f "$PREPACKED/$full.tar.gz" ]; then
  mkdir -p dist/rig-archive
  cp "$PREPACKED/$full.tar.gz" "$PREPACKED/$slim.tar.gz" dist/rig-archive/
  exit 0
fi
build=$(mktemp -d "$TMPDIR/build.XXXXXXXX")
mkdir "$build/out"
# Real file(1) reads these headers; the edge does not stand in for architecture detection.
elf() { printf '%b%b%b' '\\x7fELF\\x02\\x01\\x01\\0\\0\\0\\0\\0\\0\\0\\0\\0\\x02\\0' "$1" '\\0\\x01\\0\\0\\0'; }
mach() { printf '%b%b%b' '\\xcf\\xfa\\xed\\xfe' "$1" '\\0\\0\\x01\\0\\0\\0\\0\\x02\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0'; }
case "$platform" in
  linux-x86_64) elf '\\x3e'; suffix=so ;;
  linux-aarch64) elf '\\xb7'; suffix=so ;;
  darwin-arm64) mach '\\x0c'; suffix=dylib ;;
  darwin-x86_64) mach '\\x07'; suffix=dylib ;;
esac > "$build/header"
cp "$build/header" "$build/out/seatd"
chmod +x "$build/out/seatd"
for member in seatd-daemon seatd-holder seatd-attach seatd-send seat seatd-pipe seatd-web seatd-workflows; do
  if [ "$platform" = "$OMIT_WORKFLOWS_LANE" ] && [ "$member" = seatd-workflows ]; then continue; fi
  ln -s seatd "$build/out/$member"
done
cp "$build/header" "$build/out/libseatd_screen.$suffix"
if [ "$platform" = "$WRONG_ARCH_LANE" ]; then
  elf '\\x3e' > "$build/out/libseatd_screen.$suffix"
fi
scripts/pack-release.sh "$build/out" "$full" dist/rig-archive "$slim"
`;

// Stand in for the other hosts and their compilers. Packing (once for the file, `prepackArchives`), receipt, guest Docker
// wiring and checksum generation are real.
const REMOTE = `#!/bin/bash
set -euo pipefail
test "$(git rev-list --count --all)" = 1
test -z "$(git remote)"
# The runner creates a second commit on the way to the builder.
snapshot=$(git commit-tree "$(git write-tree)" -p HEAD -m "runner snapshot")
neutral='seatd release builder seatd-build@example.invalid seatd release builder seatd-build@example.invalid'
while IFS= read -r identity; do
  if [ "$identity" != "$neutral" ]; then
    printf '%s\\n' 'the release transport did not use a neutral identity' >&2
    exit 1
  fi
done < <(git log --format='%an %ae %cn %ce' "$snapshot")
test "$(pwd -P)" = "$(git rev-parse --show-toplevel)/source"
test ! -e ../bun.lock
test ! -e private
test ! -e dirty
test "$(cat selected)" = "selected commit"
test "$1" = sh && test "$2" = -ec && test "$4" = sh
invocation=$3
shift 4
case "$1" in
  linux-* | darwin-*)
    platform=$1 full=$3 slim=$4
    test "$(basename "$0"):$RELEASE_EDGE" = "runner-$platform:fixture"
    pack-lane "$@"
    exec tar -C dist/rig-archive -cf - "$full.tar.gz" "$slim.tar.gz"
    ;;
  *)
    shift
    test "$1" = linux-aarch64
    test "$(basename "$0"):$RELEASE_EDGE" = "runner-linux-aarch64:fixture"
    exec sh -ec "$invocation" sh 'pack-lane "$@"' "$@"
    ;;
esac
`;

const EXECUTABLES: readonly string[] = [
  "edge/docker",
  "edge/gh",
  "edge/pack-lane",
  "scripts/export-oss.sh",
  ...PLATFORMS.map((p) => `edge/runner-${p}`),
];

async function withReleaseTree(
  use: (tree: string, commit: string, options: { cwd: string; env: Record<string, string> }) => Promise<void>,
): Promise<void> {
  const scripts = await Promise.all(
    SCRIPTS.map(
      async (name) => [`scripts/${name}`, await Bun.file(new URL(name, import.meta.url)).text()] as const,
    ),
  );
  const fixture = {
    ...Object.fromEntries(scripts),
    ".tool-versions": "bun 1.4.5\n",
    "scripts/check-machine/Dockerfile": "FROM scratch\n",
    "scripts/export-oss.sh": EXPORT,
    ...Object.fromEntries(PLATFORMS.map((platform) => [`edge/runner-${platform}`, REMOTE])),
    "edge/docker": DOCKER,
    "edge/gh": '#!/bin/sh\nprintf "%s\\n" "gh was called" >> "$TMPDIR/gh"\nexit 99\n',
    "edge/pack-lane": PACK_LANE,
    "scratch/.keep": "",
    ...Object.fromEntries([["LICENSE", "license\n"]]),
    "THIRD_PARTY_NOTICES.md": "notices\n",
    selected: "selected commit\n",
    [PIPE_MANIFEST]: pipeManifestAt(RELEASED_VERSION),
  };
  await withTree(fixture, async (tree) => {
    const options = { cwd: tree, env: environmentOf(tree) };
    await setUp(["chmod", "+x", ...EXECUTABLES, ...SCRIPTS.map((name) => `scripts/${name}`)], options);
    await setUpGit(tree, "init", "--initial-branch=main");
    await Bun.write(`${tree}/private`, "private ancestor content\n");
    await setUpGit(tree, "add", "private");
    await setUpGit(tree, "commit", "-m", "private ancestor");
    await setUpGit(tree, "rm", "private");
    await setUpGit(
      tree,
      "add",
      ".tool-versions",
      "scripts",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "selected",
      "apps",
    );
    await setUpGit(tree, "commit", "-m", "release input");
    const commit = (await setUpGit(tree, "rev-parse", "HEAD")).trim();
    await Bun.write(`${tree}/selected`, "later commit\n");
    await Bun.write(`${tree}/${PIPE_MANIFEST}`, pipeManifestAt(LATER_VERSION));
    await setUpGit(tree, "commit", "-am", "later code");
    await Bun.write(`${tree}/selected`, "dirty edit\n");
    await Bun.write(`${tree}/${PIPE_MANIFEST}`, pipeManifestAt(DIRTY_VERSION));
    await Bun.write(`${tree}/dirty`, "dirty untracked file\n");
    await use(tree, commit, options);
  });
}

/**
 * Packs every lane's pair of archives once, with the real `pack-release.sh`, into a folder of its own that the lanes of
 * every test then serve (the packing is the same for each, and the commit it was packed from is not in it). What each
 * lane received is still checked by `rig-build.sh` and by the tests.
 */
async function prepackArchives(): Promise<void> {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-release-prepacked-${crypto.randomUUID()}`;
  const files = {
    "scripts/pack-release.sh": await Bun.file(new URL("pack-release.sh", import.meta.url)).text(),
    "edge/pack-lane": PACK_LANE,
    ...Object.fromEntries([["LICENSE", "license\n"]]),
    "THIRD_PARTY_NOTICES.md": "notices\n",
    "scratch/.keep": "",
  };
  await withTree(files, async (tree) => {
    const options = { cwd: tree, env: environmentOf(tree) };
    await setUp(["chmod", "+x", "edge/pack-lane", "scripts/pack-release.sh"], options);
    await setUp(["mkdir", "-p", folder], options);
    await Promise.all(
      PLATFORMS.map(async (platform) => {
        const full = `seatd-${RELEASED_VERSION}-${platform}`;
        const slim = `seatd-pipe-${RELEASED_VERSION}-${platform}`;
        await setUp(["edge/pack-lane", platform, "prepack", full, slim, ...ARCH_ARGS[platform]], options);
        await setUp(
          ["cp", `dist/rig-archive/${full}.tar.gz`, `dist/rig-archive/${slim}.tar.gz`, folder],
          options,
        );
      }),
    );
  });
  prepacked = folder;
}

/** Removes what `prepackArchives` packed, and has later lanes pack their own. */
async function removePrepackedArchives(): Promise<void> {
  const folder = prepacked;
  prepacked = "";
  if (folder !== "") {
    await Bun.spawn(["rm", "-rf", folder]).exited;
  }
}

export {
  environmentOf,
  PLATFORMS,
  prepackArchives,
  RELEASED_VERSION,
  removePrepackedArchives,
  runnerSetting,
  withReleaseTree,
};
