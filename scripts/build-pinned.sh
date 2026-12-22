#!/usr/bin/env bash
# seatd's build (scripts/build.ts) with the bun .tool-versions pins and the Rust release rust-toolchain.toml pins,
# whatever bun and cargo the machine it runs on has. scripts/rig-build.sh runs it on a build machine, Linux x86_64,
# Linux arm64 or a Mac with Apple silicon, so the binaries are built off the machine the seats live on, and a Mac's
# are built on a Mac, whose linker and SDK the screen engine's library needs. A compiled program carries the bun that
# compiled it, so the pin is what runs.
#
#   scripts/build-pinned.sh [--arch darwin-x86_64|darwin-x64] [--archive NAME [--pipe-archive NAME]] [PROGRAM ...]
#       Run from the tree's root. Output is dist/rig-build (dist/rig-build-darwin-x86_64 for an Intel Mac build).
#       --archive packs only this build under dist/rig-archive/. With --pipe-archive, it packs both bundles
#       for the release manifest; otherwise, it writes a checksum beside the single archive.
#
# Both toolchains are fetched once into .toolchain/ in the tree's folder, which git ignores and the build runner keeps between
# runs, so nothing of the machine's own (its home, its shell files, its system bun) is changed.
set -euo pipefail

say() { printf 'build-pinned: %s\n' "$*" >&2; }

# In a shell that Rosetta 2 translates, a Mac with Apple silicon says it is an Intel one, and the build would be too.
# It starts again as the Mac's own; only --arch asks for an Intel build there. sysctl may be off a seat's PATH.
if [ "$(uname -s)/$(uname -m)" = Darwin/x86_64 ] &&
  [ "$(PATH=$PATH:/usr/sbin; sysctl -n sysctl.proc_translated 2> /dev/null)" = 1 ]; then
  say "Rosetta 2 translates this shell; building as the Mac's own arm64"
  exec arch -arm64 /bin/bash "$0" "$@"
fi

archive=
pipe_archive=
arch=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --arch)
      case ${2-} in
        darwin-x86_64 | darwin-x64) arch=darwin-x86_64 ;;
        *) say "--arch takes darwin-x86_64 (or darwin-x64), not '${2-}'"; exit 64 ;;
      esac
      shift 2
      ;;
    --archive)
      archive=${2:?--archive needs a name}
      case $archive in
        '' | [!A-Za-z0-9]* | *[!A-Za-z0-9._+-]*)
          say "$archive is not an archive name: use letters, digits, and . _ + -, starting with a letter or digit"
          exit 64
          ;;
      esac
      shift 2
      ;;
    --pipe-archive)
      pipe_archive=${2:?--pipe-archive needs a name}
      shift 2
      ;;
    *) break ;;
  esac
done
if [ -n "$pipe_archive" ]; then
  case $pipe_archive in
    [!A-Za-z0-9]* | *[!A-Za-z0-9._+-]*) say "invalid pipe archive name: $pipe_archive"; exit 64 ;;
  esac
  if [ -z "$archive" ] || [ "$archive" = "$pipe_archive" ]; then
    say "--pipe-archive needs a distinct --archive name"
    exit 64
  fi
fi

host=$(uname -s)/$(uname -m)
if [ "$host" = Darwin/x86_64 ]; then
  arch=darwin-x86_64
fi
cross=
if [ "$arch" = darwin-x86_64 ] && [ "$host" = Darwin/arm64 ]; then
  cross=1
fi
if [ -n "$arch" ] && [[ "$host" != Darwin/* ]]; then
  say "$arch needs a macOS host with Apple's linker and SDK; this is $host"
  exit 64
fi
tree=$(pwd -P)
tools=$tree/.toolchain
bun_version=$(sh "$(dirname "$0")/bun-pin.sh" "$tree") || exit 64
rust_version=$(sed -n 's/^channel = "\(.*\)"/\1/p' "$tree/packages/screen-engine/native/rust-toolchain.toml")
if [ -z "$rust_version" ]; then
  say "run it from seatd's root: rust-toolchain.toml's channel was not found"
  exit 64
fi
case "$host" in
  Linux/x86_64) bun_asset="bun-linux-x64" ;;
  Linux/aarch64) bun_asset="bun-linux-aarch64" ;;
  Darwin/arm64 | Darwin/x86_64)
    case "$host" in
      Darwin/arm64) bun_asset="bun-darwin-aarch64" ;;
      Darwin/x86_64) bun_asset="bun-darwin-x64" ;;
    esac
    # cargo links with the cc of Apple's command line tools, which also bring the python3 that unpacks bun. Without
    # them both are stubs, so the build is refused before anything is fetched. xcrun answers for the tools themselves,
    # where xcode-select -p only repeats the folder it was told.
    if ! xcrun --find cc > /dev/null 2>&1; then
      say "this Mac has no command line tools, which link the screen engine: run xcode-select --install, then build again"
      exit 69
    fi
    ;;
  *)
    say "builds on Linux x86_64, Linux aarch64 and macOS arm64 or x86_64, and this is $host"
    exit 64
    ;;
esac

bun_home=$tools/bun-$bun_version
bun=$bun_home/bin/bun
# A Bun builds for its own architecture, and an earlier run in a translated shell may have kept an Intel one here.
bun_arch=x64
case "$bun_asset" in *-aarch64) bun_arch=arm64 ;; esac
if [ ! -x "$bun" ] || [ "$("$bun" -p 'Bun.version + " " + process.arch')" != "$bun_version $bun_arch" ]; then
  say "fetching bun $bun_version"
  rm -rf "$bun_home" && mkdir -p "$bun_home/bin"
  curl -fsSL -o "$bun_home/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/$bun_asset.zip"
  python3 -m zipfile -e "$bun_home/bun.zip" "$bun_home"
  mv "$bun_home/$bun_asset/bun" "$bun" && chmod +x "$bun"
  rm -rf "${bun_home:?}/bun.zip" "${bun_home:?}/${bun_asset:?}"
fi

export PATH=$bun_home/bin:$PATH
rust=
# Match stageLibrary in build.ts: only standalone pipe and coordinator builds need no Rust.
needs_rust=
if [ "$#" -eq 0 ]; then needs_rust=1; fi
for program in "$@"; do
  case "$program" in
    seatd-pipe | seatd-workflows) ;;
    *) needs_rust=1 ;;
  esac
done
if [ -n "$needs_rust" ]; then
  export RUSTUP_HOME=$tools/rustup
  export CARGO_HOME=$tools/cargo
  # So does a Rust. build.ts goes by file times, so the library an Intel one built goes with it.
  if [ "$host" = Darwin/arm64 ] && [ -x "$CARGO_HOME/bin/cargo" ]; then
    case $("$CARGO_HOME/bin/rustc" -vV 2> /dev/null) in
      *"host: aarch64-apple-darwin"*) ;;
      *)
        say "the kept Rust is not one for Apple silicon"
        # The library first: with the Rust gone, a run cut off here would find nothing wrong with it.
        rm -rf "$tree/packages/screen-engine/native/target/release" "${tools:?}/rustup" "${tools:?}/cargo"
        ;;
    esac
  fi
  if [ ! -x "$CARGO_HOME/bin/cargo" ]; then
    say "fetching Rust $rust_version"
    curl -fsSL https://sh.rustup.rs \
      | sh -s -- -y --quiet --profile minimal --default-toolchain "$rust_version" --no-modify-path
  fi
  export PATH=$CARGO_HOME/bin:$PATH
  if [ -n "$cross" ]; then
    "$CARGO_HOME/bin/rustup" target add --toolchain "$rust_version" x86_64-apple-darwin
  fi
  rust=" and $(rustc --version)"
fi

"$bun" install --frozen-lockfile --ignore-scripts
if [ -n "$cross" ]; then
  set -- --target=bun-darwin-x64 "$@"
fi
if [ -n "$archive" ]; then
  packed=$tree/dist/rig-archive
  rm -rf "$packed"
  # build.ts stages only the current artifacts and verifies Intel builds before calling the packer.
  if [ -n "$pipe_archive" ]; then
    set -- --pipe-archive "$pipe_archive" "$@"
  fi
  "$bun" scripts/build.ts --out "$packed" --archive "$archive" "$@"
  say "packed $archive.tar.gz, $(du -h "$packed/$archive.tar.gz" | cut -f1)"
else
  out=$tree/dist/rig-build
  if [ -n "$arch" ]; then
    # The remote tree is reused; sign only the Mach-Os from the current build.
    out=$out-$arch
    rm -rf -- "$out"
  fi
  "$bun" scripts/build.ts --out "$out" "$@"
  if [ -n "$arch" ]; then
    scripts/check-intel-build.sh "$out"
  fi
fi
say "built with bun $("$bun" --version)$rust on $(uname -n), $(uname -m)"
