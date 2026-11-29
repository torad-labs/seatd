#!/usr/bin/env bash
# seatd's whole check, `bun run check`, in a Linux machine booted with its own systemd (check-machine/Dockerfile),
# on the machine this runs on. The pre-push hook runs it through the runner SEATD_REMOTE_CHECK names, which takes the
# pushed commit's tree to another machine with room and runs this there, so the check never crowds the machine the
# seats live on.
#
#   scripts/remote-check.sh [COMMAND ...]
#       run from the tree's root: runs COMMAND in the machine (default: bun run check) as the check's user, and exits
#       as it did, or 75 when the machine could not be made ready, so the hook can say it never ran. A seat can run one
#       test file there the same way, after the install and the screen engine's build that the check would do:
#       $SEATD_REMOTE_CHECK scripts/remote-check.sh bun test <file>
#
# What it makes is kept for the next run, so a run starts from the last one's results: the image, built once for each
# version of its Dockerfile, the node_modules the check installs for Linux and the screen engine's cargo output, in
# Docker volumes. The tree itself is the copy the runner keeps on that machine. Written for bash 3.2, which macOS
# ships.
set -euo pipefail

say() { printf 'remote-check: %s\n' "$*" >&2; }
# Docker Desktop puts its command in /usr/local/bin, which a Mac's non-login shell leaves off its PATH.
PATH=$PATH:/usr/local/bin

tree=$(pwd -P)
if [ ! -f "$tree/scripts/check-machine/Dockerfile" ]; then
  say "run it from seatd's root; $tree has no scripts/check-machine/Dockerfile"
  exit 64
fi
# The bun the image installs is .tool-versions' pin, so the image's name carries it beside the Dockerfile's hash.
bun_version=$(sh "$(dirname "$0")/bun-pin.sh" "$tree") || exit 64
if ! command -v docker > /dev/null || ! docker info > /dev/null 2>&1; then
  say "Docker does not answer on $(uname -n)"
  exit 75
fi

hash_of() {
  if command -v sha256sum > /dev/null; then
    sha256sum "$1" | cut -c1-12
  else
    shasum -a 256 "$1" | cut -c1-12
  fi
}

# At most 4 CPUs and 8 GiB, and never more than three quarters of what Docker's own machine has, so the run leaves
# the rest of the machine to its owner. The suite needs 2 CPUs and 4 GiB (scripts/container-check.sh).
docker_cpus=$(docker info --format '{{.NCPU}}')
docker_mib=$(($(docker info --format '{{.MemTotal}}') / 1048576))
cpus=${SEATD_CHECK_CPUS:-$((docker_cpus < 4 ? docker_cpus : 4))}
memory_mib=$((docker_mib * 3 / 4))
if [ "$memory_mib" -gt 8192 ]; then
  memory_mib=8192
fi
memory=${SEATD_CHECK_MEMORY:-${memory_mib}m}
image=seatd-check:$(hash_of "$tree/scripts/check-machine/Dockerfile")-bun$bun_version
if ! docker image inspect "$image" > /dev/null 2>&1; then
  say "building $image, once for this version of its Dockerfile and of bun"
  docker build --quiet --build-arg "BUN_VERSION=$bun_version" --tag "$image" "$tree/scripts/check-machine" > /dev/null
fi

name=seatd-check-$$-$RANDOM
cleanup() { docker rm --force --volumes "$name" > /dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Privileged with a cgroup namespace of its own, so its systemd manages its own cgroups and the scopes the tests make
# stay inside it. /tmp is an anonymous volume on the machine's disk, never memory, as the container check's was.
docker run --detach --name "$name" --privileged --cgroupns=private \
  --cpus "$cpus" --memory "$memory" --memory-swap "$memory" \
  --tmpfs /run --tmpfs /run/lock --volume /tmp \
  --volume "$tree:/w" \
  --volume seatd-check-node-modules:/w/node_modules \
  --volume seatd-check-cargo-target:/w/packages/screen-engine/native/target \
  --volume seatd-check-cargo-registry:/home/check/.cargo/registry \
  "$image" > /dev/null

# The volumes come up owned by root; the check's user writes them.
docker exec "$name" chown check:check /w/node_modules /w/packages/screen-engine/native/target \
  /home/check/.cargo/registry
docker exec "$name" chmod 1777 /tmp

# Its systemd boots, then the check's user manager answers on its bus; a machine that never gets there is not a
# check that failed.
ready=
for _ in $(seq 1 120); do
  if docker exec "$name" test -S /run/user/1000/bus 2> /dev/null \
    && docker exec --user check --env XDG_RUNTIME_DIR=/run/user/1000 "$name" systemctl --user is-system-running \
      > /dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ -z "$ready" ]; then
  say "the check machine's user manager never answered"
  docker exec "$name" systemctl --failed --no-pager >&2 || true
  exit 75
fi

# The whole check installs and builds the screen engine itself; any other command finds both done first, from what
# the volumes already hold, so one test file runs as it would in the check.
if [ "$#" -eq 0 ]; then
  set -- bun run check
else
  set -- bash -c 'bun install --frozen-lockfile --ignore-scripts > /dev/null && bun scripts/build-native.ts > /dev/null &&
    exec "$@"' remote-check "$@"
fi
status=0
docker exec --user check --workdir /w \
  --env HOME=/home/check \
  --env XDG_RUNTIME_DIR=/run/user/1000 \
  --env DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
  --env PATH=/home/check/.bun/bin:/home/check/.cargo/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  --env SEATD_WEB_TEST_CHROMIUM=/usr/bin/chromium \
  "$name" "$@" || status=$?
say "exit=$status on $(uname -n), ${cpus} CPUs and ${memory} of memory"
exit "$status"
