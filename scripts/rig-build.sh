#!/usr/bin/env bash
# Build one release lane from the already swept export, then receive its two archives.
#   scripts/rig-build.sh PLATFORM SOURCE_COMMIT VERSION EXPORT_FOLDER PENDING_FOLDER RUNNER
set -euo pipefail

platform=${1:?platform required}
commit=${2:?source commit required}
version=${3:?version required}
exported=${4:?export folder required}
pending=${5:?pending folder required}
IFS=$' \t' read -r -a runner <<< "${6:?runner command required}"
if [ -z "${runner[0]-}" ]; then
  printf '%s\n' "rig-build: runner command required for $platform" >&2
  exit 64
fi
case "$platform" in
  linux-x86_64 | linux-aarch64 | darwin-arm64 | darwin-x86_64) ;;
  *) printf "rig-build: unknown platform: %s\n" "$platform" >&2; exit 64 ;;
esac

scratch=$(mktemp -d "${TMPDIR:-/tmp}/seatd-release-lane.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
lane=$scratch/seatd-oss-release-$platform
# Every folder the lane uses, made by one process: each start costs more than the work on a loaded Mac (#163).
mkdir -p "$lane/source" "$scratch/template" "$scratch/receive" "$scratch/full" "$scratch/slim"
cp -pRP "$exported/." "$lane/source/"
# A caller's Git hooks or environment cannot attach the transport to their object database.
while IFS= read -r variable; do unset "$variable"; done < <(git rev-parse --local-env-vars)
# These cover both the parentless commit and the runner's snapshot of it.
export GIT_AUTHOR_NAME="seatd release builder" GIT_AUTHOR_EMAIL="seatd-build@example.invalid"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GIT_AUTHOR_DATE="2000-01-01T00:00:00Z"
export GIT_COMMITTER_DATE="$GIT_AUTHOR_DATE"
# The template holds only the repository's config, which Git copies in at init: no caller's hooks, and a runner's
# snapshot commit is not signed even when a global setting asks for that.
printf '[commit]\n\tgpgSign = false\n' > "$scratch/template/config"
git -C "$lane" init -q --template="$scratch/template" --initial-branch=transport
git -C "$lane" add -f -- source
tree=$(git -C "$lane" write-tree)
git -C "$lane" update-ref HEAD "$(git -C "$lane" commit-tree "$tree" -m "Release source snapshot")"

full=seatd-$version-$platform
slim=seatd-pipe-$version-$platform

# Do the execution proof where the packaged programs can actually run. The packed daemon also
# carries a Bun of the right architecture, so it can open the library without another toolchain.
IFS= read -r -d '' native <<'REMOTE' || :
(
  set -eu
  platform=$1 commit=$2 full=$3 slim=$4
  shift 4
  SEATD_RELEASE_COMMIT="$commit" CARGO_BUILD_JOBS=4 \
    scripts/build-pinned.sh "$@" --archive "$full" --pipe-archive "$slim"
  proof=$PWD/dist/rig-archive/.proof
  mkdir -p "$proof/slim"
  tar -xzf "dist/rig-archive/$full.tar.gz" -C "$proof"
  tar -xzf "dist/rig-archive/$slim.tar.gz" -C "$proof/slim"
  case "$platform" in
    darwin-x86_64) set -- /usr/bin/arch -x86_64; suffix=dylib ;;
    darwin-arm64) set --; suffix=dylib ;;
    *) set --; suffix=so ;;
  esac
  env -i "$@" "$proof/slim/seatd-pipe" --help
  env -i BUN_BE_BUN=1 "$@" "$proof/$full/seatd-daemon" -e '
    import { dlopen } from "bun:ffi";
    const name = process.argv.at(-1);
    const lib = dlopen(name, {
      sd_new: { args: ["u32", "u32", "u32"], returns: "ptr" },
      sd_free: { args: ["ptr"], returns: "void" },
    });
    const screen = lib.symbols.sd_new(80, 24, 0);
    if (!screen) throw new Error("the screen engine did not allocate a screen");
    lib.symbols.sd_free(screen);
    lib.close();
    console.log("screen engine loaded: " + name);
  ' "$proof/$full/libseatd_screen.$suffix"
) >&2
REMOTE
IFS= read -r -d '' guest <<'REMOTE' || :
(
  set -eu
  export PATH="$PATH:/usr/local/bin"
  inner=$1; shift
  bun_version=$(sh scripts/bun-pin.sh .) || exit 64
  if ! docker info >/dev/null; then
    exit 75
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    digest=$(sha256sum scripts/check-machine/Dockerfile)
  else
    digest=$(shasum -a 256 scripts/check-machine/Dockerfile)
  fi
  image=seatd-check:$(printf "%.12s" "$digest")-bun$bun_version-arm64
  if [ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image" 2>/dev/null || :)" != linux/arm64 ]; then
    docker build --platform linux/arm64 --build-arg "BUN_VERSION=$bun_version" --tag "$image" scripts/check-machine >&2
  fi
  exec docker run --rm --pull=never --platform linux/arm64 --cpus 4 --memory 8g \
    --user "$(id -u):$(id -g)" --env HOME=/tmp \
    --volume "$(pwd -P):/w" --workdir /w "$image" sh -ec "$inner" sh "$@"
)
shift
REMOTE

# Signature verification needs the Mac. Inspect the returned archives with file(1) on the
# assembly machine instead of making the build runner provide another utility.
IFS= read -r -d '' send <<'REMOTE' || :
platform=$1 full=$3 slim=$4
packed=dist/rig-archive
proof=$packed/.proof
trap 'rm -rf -- "$proof"' EXIT
case "$platform" in
  darwin-*)
    for binary in seatd libseatd_screen.dylib; do
      codesign -v "$proof/$full/$binary"
    done
    for applet in seatd-daemon seatd-holder seatd-attach seatd-send seat seatd-pipe seatd-web seatd-workflows; do
      [ -L "$proof/$full/$applet" ] && [ "$(readlink "$proof/$full/$applet")" = seatd ]
    done
    codesign -v "$proof/slim/seatd-pipe"
    printf 'signatures verified for %s\n' "$platform" >&2 ;;
esac
COPYFILE_DISABLE=1 tar --no-xattrs -C "$packed" -cf - "$full.tar.gz" "$slim.tar.gz"
REMOTE

args=(sh "$platform" "$commit" "$full" "$slim")
case "$platform" in
  linux-aarch64) runner+=(sh -ec "$guest$send" sh "$native" "${args[@]:1}") ;;
  darwin-x86_64) runner+=(sh -ec "$native$send" "${args[@]}" --arch darwin-x86_64) ;;
  *) runner+=(sh -ec "$native$send" "${args[@]}") ;;
esac
wire=$scratch/archives.tar
status=0
(cd "$lane/source" && "${runner[@]}") </dev/null >"$wire" || status=$?
if [ "$status" -ne 0 ]; then
  printf "rig-build: %s did not finish (exit %s)\n" "$platform" "$status" >&2
  exit "$status"
fi
members=$(tar -tf "$wire")
if [ "$members" != "$(printf "%s\n" "$full.tar.gz" "$slim.tar.gz")" ]; then
  printf "rig-build: unexpected files in the %s transfer\n" "$platform" >&2
  exit 1
fi
tar -xf "$wire" -C "$scratch/receive" "$full.tar.gz" "$slim.tar.gz"
for archive in "$full.tar.gz" "$slim.tar.gz"; do
  if [ ! -f "$scratch/receive/$archive" ] || [ -L "$scratch/receive/$archive" ]; then
    printf "rig-build: %s is not a regular archive file\n" "$archive" >&2
    exit 1
  fi
done

# Prove the architecture on the received bytes without depending on file(1) on a builder.
case "$platform" in
  linux-x86_64) kind='ELF 64-bit*x86-64*'; library=libseatd_screen.so ;;
  linux-aarch64) kind='ELF 64-bit*ARM aarch64*'; library=libseatd_screen.so ;;
  darwin-arm64) kind='Mach-O 64-bit*arm64*'; library=libseatd_screen.dylib ;;
  darwin-x86_64) kind='Mach-O 64-bit*x86_64*'; library=libseatd_screen.dylib ;;
esac
# One file(1) reads every binary, a line each in the order given; each must be a regular file first.
check_binaries() {
  local path description listing index=0 descriptions=()
  for path in "$@"; do
    if [ ! -f "$path" ] || [ -L "$path" ]; then
      printf 'rig-build: %s is not a regular file\n' "$path" >&2
      return 1
    fi
  done
  listing=$(LC_ALL=C file -b -- "$@") || return
  while IFS= read -r description; do
    descriptions+=("$description")
  done <<< "$listing"
  if [ "${#descriptions[@]}" -ne "$#" ]; then
    printf 'rig-build: file(1) did not describe every binary of %s\n' "$platform" >&2
    return 1
  fi
  for path in "$@"; do
    description=${descriptions[$index]}
    index=$((index + 1))
    case "$description" in
      $kind) printf 'rig-build: %s: %s\n' "${path##*/}" "$description" >&2 ;;
      *) printf 'rig-build: %s is not a %s binary: %s\n' "${path##*/}" "$platform" "$description" >&2; return 1 ;;
    esac
  done
}
check_tar_archive() {
  local archive=$1 allow_applet_links=${2:-0} line mode target
  while IFS= read -r line; do
    mode=${line%% *}
    case "$mode" in
      -[rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-]* | d[rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-]*) ;;
      l[rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-]*)
        if [ "$allow_applet_links" != 1 ]; then
          printf 'rig-build: disallowed symlink entry in %s: %s\n' "${archive##*/}" "$line" >&2
          return 1
        fi
        case "$line" in
          *" $full/seat -> seatd" | *" $full/seatd-daemon -> seatd" | *" $full/seatd-holder -> seatd" | \
          *" $full/seatd-attach -> seatd" | *" $full/seatd-send -> seatd" | *" $full/seatd-pipe -> seatd" | \
          *" $full/seatd-web -> seatd" | *" $full/seatd-workflows -> seatd") ;;
          *)
            printf 'rig-build: disallowed symlink entry in %s: %s\n' "${archive##*/}" "$line" >&2
            return 1 ;;
        esac ;;
      *) printf 'rig-build: disallowed archive entry mode (%s) in %s\n' "$mode" "${archive##*/}" >&2; return 1 ;;
    esac
  done < <(LC_ALL=C tar -tvzf "$archive")
  while IFS= read -r target; do
    case "$target" in
      /* | ../* | */../* | */.. | ..)
        printf 'rig-build: unsafe archive member path (%s) in %s\n' "$target" "${archive##*/}" >&2
        return 1 ;;
    esac
  done < <(LC_ALL=C tar -tzf "$archive")
}
check_tar_archive "$scratch/receive/$full.tar.gz" 1
check_tar_archive "$scratch/receive/$slim.tar.gz" 0
tar -xzf "$scratch/receive/$full.tar.gz" -C "$scratch/full"
tar -xzf "$scratch/receive/$slim.tar.gz" -C "$scratch/slim"
full_tree=$scratch/full/$full
slim_tree=$scratch/slim
shopt -s dotglob nullglob
full_roots=("$scratch/full/"*)
slim_members=("$slim_tree/"*)
if [ "${#full_roots[@]}" -ne 1 ] || [ "${full_roots[0]}" != "$full_tree" ] ||
  [ ! -d "$full_tree" ] || [ -L "$full_tree" ] || [ "${#slim_members[@]}" -ne 3 ]; then
  printf 'rig-build: unexpected archive layout for %s\n' "$platform" >&2
  exit 1
fi
for member in seatd "$library"; do
  if [ ! -f "$full_tree/$member" ] || [ -L "$full_tree/$member" ]; then
    printf 'rig-build: %s missing or not a regular file in %s\n' "$member" "$full.tar.gz" >&2
    exit 1
  fi
done
# One find(1) names every link in the folder whose target is exactly seatd, in place of a readlink(1) for each.
linked=$'\n'$(CDPATH= cd -P -- "$full_tree" && find . -mindepth 1 -maxdepth 1 -type l -lname seatd)$'\n'
for member in seatd-daemon seatd-holder seatd-attach seatd-send seat seatd-pipe seatd-web seatd-workflows; do
  case $linked in
    *$'\n'"./$member"$'\n'*) ;;
    *)
      printf 'rig-build: %s must be a relative symlink to seatd in %s\n' "$member" "$full.tar.gz" >&2
      exit 1 ;;
  esac
done
for member in seatd-pipe LICENSE THIRD_PARTY_NOTICES.md; do
  if [ ! -f "$slim_tree/$member" ] || [ -L "$slim_tree/$member" ]; then
    printf 'rig-build: %s is missing or not a regular file in %s\n' "$member" "$slim.tar.gz" >&2
    exit 1
  fi
done
binaries=()
for artifact in "$full_tree/"* "${slim_members[@]}"; do
  case "${artifact##*/}" in
    LICENSE | THIRD_PARTY_NOTICES.md | *.plist | *.service)
      if [ -f "$artifact" ] && [ ! -L "$artifact" ] && [ ! -x "$artifact" ]; then continue; fi
      printf 'rig-build: %s must be a non-executable regular file\n' "${artifact##*/}" >&2
      exit 1 ;;
    seat | seatd-daemon | seatd-holder | seatd-attach | seatd-send | seatd-pipe | seatd-web | seatd-workflows)
      if [ "$artifact" != "$slim_tree/seatd-pipe" ]; then continue; fi ;;
  esac
  binaries+=("$artifact")
done
check_binaries "${binaries[@]}"
mv "$scratch/receive/$full.tar.gz" "$scratch/receive/$slim.tar.gz" "$pending/"
