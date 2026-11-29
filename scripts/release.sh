#!/usr/bin/env bash
# Prepare the eight release archives locally from one swept export. Never publish them.
#   scripts/release.sh [--dry-run] [COMMIT]
# COMMIT defaults to HEAD. A dry run accepts source markers, not possible credentials.
# The archives are named by the version in apps/pipe/package.json of that export, the one `seatd-pipe --version` prints.
# Set SEATD_RELEASE_RUNNER_<PLATFORM> (uppercase, underscores) for each lane. A runner is a
# command and optional whitespace-separated arguments, not shell source; it runs the supplied
# argv in the remote copy of the current folder and returns its stdout, stderr and status.
set -euo pipefail

say() { printf "release: %s\n" "$*" >&2; }
dry=
if [ "${1-}" = --dry-run ]; then
  dry=1
  shift
fi
if [ "$#" -gt 1 ] || [[ ${1-} == -* ]]; then
  say "usage: scripts/release.sh [--dry-run] [COMMIT]"
  exit 64
fi

root=$(git rev-parse --show-toplevel)
if [ -f "$root/.docs/release-runners.env" ]; then
  source "$root/.docs/release-runners.env"
fi
platforms=(linux-x86_64 linux-aarch64 darwin-arm64 darwin-x86_64)
runners=()
for platform in "${platforms[@]}"; do
  setting=SEATD_RELEASE_RUNNER_$(printf '%s' "$platform" | tr '[:lower:]-' '[:upper:]_')
  runner=${!setting-}
  if [ -z "${runner//[[:space:]]/}" ]; then
    say "set $setting to the runner command for $platform"
    exit 64
  fi
  runners+=("$runner")
done
commit=$(git -C "$root" rev-parse --verify "${1:-HEAD}^{commit}")
short=${commit:0:7}
name=release-$short
out=$root/dist/$name
if [ -e "$out" ] || [ -L "$out" ]; then
  say "$out already exists; move it before preparing a fresh release"
  exit 1
fi

mkdir -p "$root/dist"
scratch=$(mktemp -d "$root/dist/.release.XXXXXXXX")
source=$scratch/input
cleanup() {
  if [ -e "$source/.git" ]; then
    git -C "$root" worktree remove --force "$source"
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
git -C "$root" worktree add --quiet --detach "$source" "$commit"

# Only this one export goes to the build lanes. The private source worktree never leaves this machine.
exported=$scratch/export
status=0
(cd "$source" && scripts/export-oss.sh "$exported") >"$scratch/sweep" || status=$?
cat "$scratch/sweep"
case $status in
  0) ;;
  1)
    if [ -z "$dry" ]; then
      say "export has hits; no build started"
      exit 1
    fi
    if grep -qE $'^HIT\t(gitleaks:|symlink\t)' "$scratch/sweep"; then
      say "export has possible credentials or disallowed symlinks; no build started"
      exit 1
    fi
    say "dry-run: building the export despite the reported hits" ;;
  *) say "export failed (exit $status); no build started"; exit "$status" ;;
esac

# The version is the pipe app's top-level "version" in the export, so the names follow the tree being released.
# LC_ALL=C so the character class is ASCII: under a UTF-8 locale GNU sed's [A-Za-z] also takes accented letters,
# which a lane's older bash would then accept into an archive name.
version=$(LC_ALL=C sed -n 's/^  "version": "\([A-Za-z0-9._+-]*\)",\{0,1\}$/\1/p' "$exported/apps/pipe/package.json" 2>/dev/null || :)
case $version in
  '' | *$'\n'* | [!A-Za-z0-9]*)
    say "no single version in apps/pipe/package.json of the export; no build started"
    exit 1 ;;
esac

pending=$scratch/$name
mkdir "$pending"
archives=()
# Runners can share a machine. Keep the cold builds from competing for it.
for i in "${!platforms[@]}"; do
  platform=${platforms[$i]}
  say "building $platform $version from the export of $short"
  "$root/scripts/rig-build.sh" "$platform" "$commit" "$version" "$exported" "$pending" "${runners[$i]}" || exit "$?"
  archives+=("seatd-$version-$platform.tar.gz" "seatd-pipe-$version-$platform.tar.gz")
done
(
  cd "$pending"
  sha256sum "${archives[@]}" > sha256sums.txt
  sha256sum -c sha256sums.txt
)
# The staging and final directories are siblings on the same filesystem; promote the entire set.
mv -n "$pending" "$root/dist/"
if [ -e "$pending" ]; then
  say "$out appeared during the build; no files replaced"
  exit 1
fi
say "prepared $out, version $version (nothing published)"
