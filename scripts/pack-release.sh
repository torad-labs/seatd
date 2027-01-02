#!/usr/bin/env bash
# Pack a staged build as NAME.tar.gz and its checksum. PIPE_NAME adds a flat archive of the pipe, the screen library it
# reads a terminal with and, in a Mac's build, the recorder it shows windows with.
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
# The build folder's links whose target is exactly seatd, named by one find(1) rather than a readlink(1) each: every
# process start counts on a loaded Mac (#163).
linked=$'\n'$(CDPATH= cd -P -- "$out" && find . -mindepth 1 -maxdepth 1 -type l -lname seatd)$'\n'
links_to_seatd() {
  case $linked in
    *$'\n'"./$1"$'\n'*) return 0 ;;
  esac
  return 1
}
valid_pipe_source() {
  if [ -L "$out/seatd-pipe" ]; then
    links_to_seatd seatd-pipe && [ -f "$out/seatd" ] && [ ! -L "$out/seatd" ] && [ -x "$out/seatd" ]
    return
  fi
  [ -f "$out/seatd-pipe" ] && [ -x "$out/seatd-pipe" ]
}
archive_name "$name"
libraries=()
if [ "$#" -ge 4 ]; then
  archive_name "$pipe_name"
  if [ "$name" = "$pipe_name" ] || ! valid_pipe_source; then
    printf "%s\n" "pack-release: a pipe archive needs its own name and a built seatd-pipe executable" >&2
    exit 64
  fi
  for library in "$out/libseatd_screen.so" "$out/libseatd_screen.dylib"; do
    if [ -f "$library" ]; then libraries+=("$library"); fi
  done
  if [ "${#libraries[@]}" -eq 0 ]; then
    printf "%s\n" "pack-release: a pipe archive needs the screen library beside seatd-pipe, which cannot read a terminal without it" >&2
    exit 64
  fi
fi

mkdir -p "$packed"
stage=$(mktemp -d "${TMPDIR:-/tmp}/seatd-pack.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -m 0755 "$stage/$name" "$stage/.pipe"
# The build folder may be a shared mount with synthetic permissions; assign modes by
# the artifact's role, on a local staging filesystem, without touching the signed bytes.
# Relative applet symlinks (`-> seatd`) are preserved as symlinks so the full archive ships one Bun runtime.
# Each mode's files go in by one install(1); the notices go last, so they replace any of the same name.
shopt -s dotglob nullglob
programs=()
pipe_programs=(seatd-pipe)
data=()
for artifact in "$out/"*; do
  if [ -L "$artifact" ]; then
    case "${artifact##*/}" in
      seat | seatd-daemon | seatd-holder | seatd-attach | seatd-send | seatd-pipe | seatd-web | seatd-workflows)
        if links_to_seatd "${artifact##*/}" && [ -f "$out/seatd" ] && [ ! -L "$out/seatd" ]; then
          ln -s seatd "$stage/$name/${artifact##*/}"
        fi
        ;;
    esac
    continue
  fi
  [ -f "$artifact" ] || continue
  case "${artifact##*/}" in
    seat | seatd | seatd-daemon | seatd-holder | seatd-attach | seatd-send | seatd-pipe | seatd-web | seatd-window | seatd-workflows) programs+=("$artifact") ;;
    *) data+=("$artifact") ;;
  esac
done
if [ "${#programs[@]}" -gt 0 ]; then
  install -m 0755 "${programs[@]}" "$stage/$name/"
fi
install -m 0644 ${data[@]+"${data[@]}"} "$root/LICENSE" "$root/THIRD_PARTY_NOTICES.md" "$stage/$name/"
if [ -n "$pipe_name" ]; then
  if [ -L "$out/seatd-pipe" ]; then
    install -m 0755 "$stage/$name/seatd" "$stage/.pipe/seatd-pipe"
  else
    install -m 0755 "$stage/$name/seatd-pipe" "$stage/.pipe/seatd-pipe"
  fi
  install -m 0644 "$root/LICENSE" "$root/THIRD_PARTY_NOTICES.md" "${libraries[@]}" "$stage/.pipe/"
  if [ -f "$out/seatd-window" ]; then
    install -m 0755 "$out/seatd-window" "$stage/.pipe/"
    pipe_programs+=(seatd-window)
  fi
fi
TZ=UTC touch -h -t 197001010000 "$stage/$name" "$stage/$name/"* "$stage/.pipe" "$stage/.pipe/"*

# BSD and GNU spell ownership differently. Neither may use the builder's account.
export COPYFILE_DISABLE=1
if [[ $OSTYPE == darwin* ]]; then
  owners=(--uid 0 --gid 0 --uname root --gname root)
else
  owners=(--owner=root:0 --group=root:0)
fi
tar --no-xattrs "${owners[@]}" -C "$stage" -czf "$packed/$name.tar.gz" "$name"
if [ -z "$pipe_name" ]; then
  (cd "$packed" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
else
  tar --no-xattrs "${owners[@]}" -C "$stage/.pipe" -czf "$packed/$pipe_name.tar.gz" "${pipe_programs[@]}" "${libraries[@]##*/}" LICENSE THIRD_PARTY_NOTICES.md
fi
