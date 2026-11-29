#!/usr/bin/env bash
# Pack a staged build as NAME.tar.gz and its checksum. PIPE_NAME adds a flat, pipe-only archive.
#   scripts/pack-release.sh OUT NAME PACKED [PIPE_NAME]
set -euo pipefail

out=${1:?usage: pack-release.sh OUT NAME PACKED [PIPE_NAME]}
name=${2:?usage: pack-release.sh OUT NAME PACKED [PIPE_NAME]}
packed=${3:?usage: pack-release.sh OUT NAME PACKED [PIPE_NAME]}
pipe_name=${4-}
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)

archive_name() {
  case $1 in
    '' | [!A-Za-z0-9]* | *[!A-Za-z0-9._+-]*)
      printf "pack-release: %s is not an archive name: use letters, digits, and . _ + -, starting with a letter or digit\n" "$1" >&2
      exit 64 ;;
  esac
}
valid_pipe_source() {
  if [ -L "$out/seatd-pipe" ]; then
    [ "$(readlink "$out/seatd-pipe")" = seatd ] && [ -f "$out/seatd" ] && [ ! -L "$out/seatd" ] && [ -x "$out/seatd" ]
    return
  fi
  [ -f "$out/seatd-pipe" ] && [ -x "$out/seatd-pipe" ]
}
archive_name "$name"
if [ "$#" -ge 4 ]; then
  archive_name "$pipe_name"
  if [ "$name" = "$pipe_name" ] || ! valid_pipe_source; then
    printf "%s\n" "pack-release: a pipe archive needs its own name and a built seatd-pipe executable" >&2
    exit 64
  fi
fi

mkdir -p "$packed"
stage=$(mktemp -d "${TMPDIR:-/tmp}/seatd-pack.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -m 0755 "$stage/$name"
# The build folder may be a shared mount with synthetic permissions; assign modes by
# the artifact's role, on a local staging filesystem, without touching the signed bytes.
# Relative applet symlinks (`-> seatd`) are preserved as symlinks so the full archive ships one Bun runtime.
shopt -s dotglob nullglob
for artifact in "$out/"*; do
  if [ -L "$artifact" ]; then
    case "${artifact##*/}" in
      seat | seatd-daemon | seatd-holder | seatd-attach | seatd-send | seatd-pipe | seatd-web)
        if [ "$(readlink "$artifact")" = seatd ] && [ -f "$out/seatd" ] && [ ! -L "$out/seatd" ]; then
          ln -s seatd "$stage/$name/${artifact##*/}"
        fi
        ;;
    esac
    continue
  fi
  [ -f "$artifact" ] || continue
  case "${artifact##*/}" in
    seat | seatd | seatd-daemon | seatd-holder | seatd-attach | seatd-send | seatd-pipe | seatd-web) mode=0755 ;;
    *) mode=0644 ;;
  esac
  install -m "$mode" "$artifact" "$stage/$name/"
done
install -m 0644 "$root/LICENSE" "$root/THIRD_PARTY_NOTICES.md" "$stage/$name/"
TZ=UTC touch -h -t 197001010000 "$stage/$name" "$stage/$name/"*

# BSD and GNU spell ownership differently. Neither may use the builder's account.
export COPYFILE_DISABLE=1
if [ "$(uname -s)" = Darwin ]; then
  owners=(--uid 0 --gid 0 --uname root --gname root)
else
  owners=(--owner=root:0 --group=root:0)
fi
tar --no-xattrs "${owners[@]}" -C "$stage" -czf "$packed/$name.tar.gz" "$name"
if [ -z "$pipe_name" ]; then
  (cd "$packed" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
else
  mkdir -m 0755 "$stage/.pipe"
  if [ -L "$out/seatd-pipe" ]; then
    install -m 0755 "$stage/$name/seatd" "$stage/.pipe/seatd-pipe"
  else
    install -m 0755 "$stage/$name/seatd-pipe" "$stage/.pipe/seatd-pipe"
  fi
  install -m 0644 "$root/LICENSE" "$root/THIRD_PARTY_NOTICES.md" "$stage/.pipe/"
  TZ=UTC touch -t 197001010000 "$stage/.pipe" "$stage/.pipe/"*
  tar --no-xattrs "${owners[@]}" -C "$stage/.pipe" -czf "$packed/$pipe_name.tar.gz" seatd-pipe LICENSE THIRD_PARTY_NOTICES.md
fi
