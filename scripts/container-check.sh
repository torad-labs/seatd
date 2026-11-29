#!/usr/bin/env bash
# seatd's whole check in a private machine of a fixed size: an ephemeral systemd-nspawn container on the host's kernel
# and programs, booted with its own systemd and a user manager, so the seat scopes the tests make are real systemd
# scopes inside it and never reach the host's. Every run gets the same CPUs and memory whatever else the host is
# doing, the check cannot take more than that, and nothing outlives the run: pass, fail, interrupt or a killed runner.
#
#   scripts/container-check.sh [TREE]   checks TREE (default: the current folder) and exits as the check did
#
# SEATD_CHECK_COMMIT       check this commit of TREE's repository: the machine's tree is the commit's tracked files
#                          alone, made in the run's folder before it starts, so nothing done in TREE meanwhile reaches
#                          it (the pre-push hook's commit). Without it the machine checks TREE as it is, live.
# SEATD_CHECK_CPUS         CPUs the machine may use, as its CPUQuota (default below)
# SEATD_CHECK_MEMORY_MIB   memory the machine may hold, as its MemoryMax (default below)
# SEATD_CHECK_COMMAND      what runs in TREE (default: bun run check)
# SEATD_CHECK_TIMEOUT_S    the run's deadline, after which the machine is ended (default: 1 hour)
# SEATD_CHECK_SHARE        a host folder the machine may write to, at the same path, as for a test report to keep
set -euo pipefail

tree=$(realpath "${1:-$PWD}")
commit=${SEATD_CHECK_COMMIT:-}
# Default CPU and memory allowance measured for the full suite inside the container.
cpus=${SEATD_CHECK_CPUS:-2}
memory_mib=${SEATD_CHECK_MEMORY_MIB:-4096}
command=${SEATD_CHECK_COMMAND:-bun run check}
timeout_s=${SEATD_CHECK_TIMEOUT_S:-3600}
user_name=$(id -un)
user_id=$(id -u)
# The container runs the real programs, never a host supervisor's PATH shims: it has no queue service of its own, and its
# caps are the run's whole allowance on the host.
guest_path="$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin"

say() { printf 'container-check: %s\n' "$*" >&2; }

# A whole check that passed is recorded by what it checked: the tree's content, this script, bun and the machine's
# size. A landing tool's whole lane checks the tree its lane has just passed, by the same command, and a push checks
# commits it passed, so a repeat answers from the record instead of running the same seven minutes again. The record is
# looked for before the run waits its turn and again once it has it, when a run of the same tree may have passed
# meanwhile. Only the whole check of a tree with nothing uncommitted is recorded, only a pass, and for a day;
# SEATD_CHECK_FRESH=1 runs the check whatever the record says.
records=${XDG_STATE_HOME:-$HOME/.local/state}/seatd-check/passed
record=
if [ "$command" = "bun run check" ] && [ -z "${SEATD_CHECK_FRESH:-}" ]; then
  checked=
  if [ -n "$commit" ]; then
    checked=$(git -C "$tree" rev-parse --verify --quiet "$commit^{tree}" || true)
  elif [ -z "$(git -C "$tree" status --porcelain 2> /dev/null || echo unknown)" ]; then
    checked=$(git -C "$tree" rev-parse --verify --quiet 'HEAD^{tree}' || true)
  fi
  if [ -n "$checked" ]; then
    bun_version=$("$HOME/.bun/bin/bun" --version 2> /dev/null || echo unknown)
    record=$records/$(printf '%s\n' "$checked" "$(sha256sum < "${BASH_SOURCE[0]}")" "$bun_version" "$cpus" \
      "$memory_mib" | sha256sum | cut -c1-32)
    if [ -f "$record" ] && [ -n "$(find "$record" -mmin -1440 2> /dev/null)" ]; then
      say "tree ${checked:0:12} passed this check at $(date -r "$record" '+%H:%M %Z'), so it is not run again: $(cat "$record")"
      exit 0
    fi
  fi
fi

# The run waits its turn twice before its machine starts: one check machine at a time on the host, which every
# lane and push share, then, where the host has a `hostshield` admission command on the PATH, its admission for the
# machine's memory.
if [ -z "${SEATD_CHECK_ADMITTED:-}" ]; then
  export SEATD_CHECK_ADMITTED=1
  self=$(realpath "${BASH_SOURCE[0]}")
  admission=()
  if command -v hostshield > /dev/null; then
    admission=(env "HOSTSHIELD_MEMORY_BUDGET_BYTES=$(((memory_mib + 256) * 1048576))"
      "HOSTSHIELD_ADMISSION_DEADLINE_MS=${HOSTSHIELD_ADMISSION_DEADLINE_MS:-1800000}" hostshield work --)
  fi
  exec flock /tmp/seatd-whole-check.lock "${admission[@]}" "$self" "$tree"
fi

# A runner killed outright leaves its folder, and its machine if the supervisor below was killed with it.
for stale in /tmp/seatd-container-check-*; do
  [ -d "$stale" ] && [ ! -L "$stale" ] && [ -O "$stale" ] || continue
  [ -f "$stale/runner.pid" ] && [ ! -L "$stale/runner.pid" ] && [ -O "$stale/runner.pid" ] || continue
  stale_pid=$(cat "$stale/runner.pid" 2> /dev/null || true)
  [[ "$stale_pid" =~ ^[0-9]+$ ]] || continue
  if ! kill -0 "$stale_pid" 2> /dev/null; then
    if [ -f "$stale/machine" ] && [ ! -L "$stale/machine" ] && [ -O "$stale/machine" ]; then
      stale_machine=$(cat "$stale/machine" 2> /dev/null || true)
      if [[ "$stale_machine" =~ ^seatd-check-[a-z0-9]+$ ]]; then
        sudo -n machinectl terminate -- "$stale_machine" 2> /dev/null || true
      fi
    fi
    sudo -n rm -rf --one-file-system -- "$stale"
  fi
done

run=$(mktemp -d /tmp/seatd-container-check-XXXXXXXX)
suffix=${run##*-}
machine=seatd-check-${suffix,,}
echo $$ > "$run/runner.pid"
echo "$machine" > "$run/machine"
supervisor_pid=
tail_pid=
cleanup() {
  if [ -n "$supervisor_pid" ] && kill -0 "$supervisor_pid" 2> /dev/null; then
    sudo -n machinectl terminate "$machine" 2> /dev/null || true
    wait "$supervisor_pid" 2> /dev/null || true
  fi
  [ -z "$tail_pid" ] || kill "$tail_pid" 2> /dev/null || true
  # The container's root writes the overlay's work folder, so the run's folder is removed as root.
  sudo -n rm -rf --one-file-system -- "$run"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

job=$run/job
out=$run/out
mkdir -p "$job/units" "$out" "$run/etc" "$run/home" "$run/tree" "$run/tmp"
# The machine's /tmp is this folder, on the host's disk, as the host's own /tmp is. nspawn would mount a tmpfs there,
# and everything the tests write under /tmp, their daemons' state and the programs the builds compile (eight of about
# 90 MB for the build's test, four for the browser worlds, kept for the whole test run), would be memory the
# machine's cap cannot reclaim, with no swap behind it. On disk it is page cache the kernel drops at will.
chmod 1777 "$run/tmp"
# The container's systemd opens these to append, so they stay the runner's to read and remove.
: > "$out/out.log"
: > "$out/result"
: > "$out/writes.log"
# The tree the machine checks. Without a commit it is TREE itself, live, under an overlay whose writes go to the run's
# folder. A commit's tree is made here instead, in the run's folder, and TREE is not its lower layer: a commit checked
# out over the live tree only rewrote what differed at that moment, so whatever a seat edited or added in TREE during
# the run showed through (03e39ac's check at 23:41 CT on November 18, 2026 failed on two tests of another seat's edits
# in progress). The commit's tracked files are written from git's objects through an index of the run's own, never
# TREE's index or files. What the check would otherwise rebuild from nothing comes from TREE as it is now, where the
# check itself judges whether it fits the commit: every node_modules folder, linked file by file (bun links the
# packages' files from its cache, and the machine's writes go to its overlay, never into a shared file), which the
# check's first step installs to the commit's lockfile; the Rust crate's release folder, copied under cargo's own
# lock, since cargo writes its bookkeeping in place and decides by mtimes; and the TypeScript build infos, which tsc
# keys by each file's content. Each tracked file the commit has as TREE has it takes TREE's mtime, so cargo finds
# exactly what it would find in TREE. The machine sees TREE's git folder under an overlay of its own, with HEAD at the
# commit and the run's index, and its first act is to refuse a tree that is not the commit.
tree_layers=(--overlay="$tree:$run/tree:$tree")
made=
if [ -n "$commit" ]; then
  made_started=$(date +%s%N)
  commit_oid=$(git -C "$tree" rev-parse --verify --quiet "$commit^{commit}") || {
    say "$commit is not a commit of $tree"
    exit 70
  }
  if [ ! -d "$tree/.git" ] || [ "$(git -C "$tree" rev-parse --show-toplevel)" != "$tree" ]; then
    say "a commit is checked in the top folder of a repository with its own .git folder, which $tree is not"
    exit 70
  fi
  src=$run/src
  mkdir -p "$src/.git" "$run/git"
  GIT_INDEX_FILE=$run/git/index git -C "$tree" read-tree "$commit_oid"
  GIT_INDEX_FILE=$run/git/index git -C "$tree" checkout-index --all --force --prefix="$src/"
  # TREE's mtime for each regular file the commit has as TREE has it now. A file edited in TREE after the comparison
  # takes a later mtime, which only has cargo rebuild; the content is the commit's whatever happens.
  cp "$run/git/index" "$run/compare-index"
  GIT_INDEX_FILE=$run/compare-index git -C "$tree" diff --name-only -z --no-renames "$commit_oid" -- |
    LC_ALL=C sort -z > "$run/changed"
  git -C "$tree" ls-tree -r -z "$commit_oid" | grep -z '^1006' | cut -z -f2- | LC_ALL=C sort -z > "$run/files"
  (cd "$tree" && LC_ALL=C comm -z -23 "$run/files" "$run/changed" |
    xargs -0 -r cp --attributes-only --preserve=timestamps --parents -t "$src" --) 2> /dev/null || true
  copied_kib=0
  while IFS= read -r -d '' entry; do
    path=${entry%/}
    [ -d "$src/$(dirname "$path")" ] || continue
    case "/$path" in
      */node_modules)
        cp -al -- "$tree/$path" "$src/$path" || {
          say "$path could not be linked into the commit's tree, as when an install changes it meanwhile"
          exit 70
        }
        ;;
      */native/target)
        [ -d "$tree/$path/release" ] || continue
        mkdir -p "$src/$path"
        flock -w 1800 "$tree/$path/release/.cargo-lock" cp -a -- "$tree/$path/release" "$src/$path/" || {
          say "$path/release could not be copied under cargo's lock within 30 minutes"
          exit 70
        }
        find "$tree/$path" -maxdepth 1 -type f -exec cp -a -t "$src/$path" -- {} +
        copied_kib=$((copied_kib + $(du -sk "$src/$path" | cut -f1)))
        ;;
      *.tsbuildinfo)
        cp -a -- "$tree/$path" "$src/$path"
        copied_kib=$((copied_kib + $(du -sk "$src/$path" | cut -f1)))
        ;;
    esac
  done < <(git -C "$tree" ls-files -z --others --ignored --exclude-standard --directory)
  GIT_INDEX_FILE=$run/git/index git --git-dir="$tree/.git" --work-tree="$src" update-index -q --refresh || true
  printf '%s\n' "$commit_oid" > "$run/git/HEAD"
  rm -f "$run/compare-index" "$run/changed" "$run/files"
  made_ms=$((($(date +%s%N) - made_started) / 1000000))
  tracked_mib=$(git -C "$tree" ls-tree -r -l "$commit_oid" |
    awk '$4 != "-" { sum += $4 } END { print int(sum / 1048576) }')
  made="files=$(git -C "$tree" ls-tree -r "$commit_oid" | wc -l) tracked_mib=$tracked_mib"
  made="$made copied_mib=$((copied_kib / 1024)) ms=$made_ms"
  say "made ${commit_oid:0:12}'s tree in the run's folder: $made"
  tree_layers=(--overlay="$src:$run/tree:$tree" --overlay="$tree/.git:$run/git:$tree/.git")
fi
# The check, the memory sampler and the result line, as scripts the units run, so systemd expands none of it, and
# the command as a file of its own, so no quote in it is read as the script's.
printf '%s\n' "$command" > "$job/command.sh"
{
  echo "cat /proc/uptime > /run/user/$user_id/seatd-check-started"
  printf 'cd %q || exit 70\n' "$tree"
  if [ -n "$commit" ]; then
    printf 'commit=%q\n' "$commit_oid"
    cat << 'EOF'
state=$(git status --porcelain --untracked-files=all) || exit 70
if [ "$(git rev-parse HEAD)" != "$commit" ] || [ -n "$state" ]; then
  echo "container-check: the machine's tree is not $commit:"
  printf '%s\n' "$state" | head -n 20
  exit 70
fi
EOF
  fi
  printf 'exec bash %q\n' "$job/command.sh"
} > "$job/run.sh"
# Each second, the peak of what the machine held that its cap cannot reclaim, anonymous memory and tmpfs, and what its
# processes wrote to disk since the second before, from each one's write_bytes. A second in which they wrote 32 MiB or
# more goes into the run's writes.log ($1) with the biggest writer, its command and the files it holds open, deleted
# ones included: a run writes gigabytes to disk and keeps a few dozen MiB, and this is how the writer is found.
cat > "$job/sample.sh" << 'EOF'
peak=0
io=/run/seatd-check-io
: > "$io"
while :; do
  held=$(awk '$1 == "anon" || $1 == "shmem" { sum += $2 } END { print int(sum / 1048576) }' /sys/fs/cgroup/memory.stat)
  if [ "$held" -gt "$peak" ]; then
    peak=$held
    echo "$peak" > /run/seatd-check-held
  fi
  top=$(ls /proc | gawk -v before="$io" -v now="$io.new" '
    BEGIN { while ((getline line < before) > 0) { split(line, field, " "); seen[field[1]] = field[2]; known = 1 } close(before) }
    /^[0-9]+$/ {
      file = "/proc/" $1 "/io"; wrote = ""
      while ((getline line < file) > 0) if (line ~ /^write_bytes: /) wrote = substr(line, 14) + 0
      close(file)
      if (wrote == "") next
      print $1, wrote > now
      delta = wrote - seen[$1]
      if (delta > 0) { total += delta; if (delta > most) { most = delta; who = $1 } }
    }
    END { close(now); if (known && total >= 33554432) printf "%d %s %d\n", total / 1048576, who, most / 1048576 }')
  [ -f "$io.new" ] && mv "$io.new" "$io"
  if [ -n "$top" ]; then
    total=${top%% *} rest=${top#* }
    who=${rest%% *} most=${rest#* }
    what=$(tr '\0' ' ' < "/proc/$who/cmdline" 2> /dev/null | cut -c1-160)
    files=$(find "/proc/$who/fd" -mindepth 1 -maxdepth 1 -printf '%l\n' 2> /dev/null | grep '^/' |
      grep -vE '^/(dev|proc|sys)/' | sort -u | head -n 5 | tr '\n' ' ')
    printf '%s %sMiB/s, %sMiB by pid %s: %s; open: %s\n' "$(cut -d' ' -f1 /proc/uptime)" "$total" "$most" "$who" \
      "$what" "$files" >> "$1/writes.log"
  fi
  sleep 1
done
EOF
cat > "$job/result.sh" << EOF
read -r started _ < /run/user/$user_id/seatd-check-started || started=0
read -r now _ < /proc/uptime
status=\$EXIT_STATUS
[ "\$EXIT_CODE" = exited ] || status=70
echo "SEATD_CHECK_RESULT exit=\$status result=\$SERVICE_RESULT seconds=\$(awk "BEGIN { print int(\$now - \$started) }") held_mib=\$(cat /run/seatd-check-held 2> /dev/null || echo 0) peak_mib=\$((\$(cat /sys/fs/cgroup/memory.peak) / 1048576)) cpu_seconds=\$(awk '\$1 == "usage_usec" { print int(\$2 / 1000000) }' /sys/fs/cgroup/cpu.stat) written_mib=\$(awk '{ for (i = 2; i <= NF; i++) if (\$i ~ /^wbytes=/) { sub(/^wbytes=/, "", \$i); sum += \$i } } END { print int(sum / 1048576) }' /sys/fs/cgroup/io.stat 2> /dev/null)" >> '$out/result'
systemctl exit "\$status"
EOF
cat > "$job/units/seatd-check.target" << 'EOF'
[Unit]
Description=seatd's whole check
Requires=seatd-check.service
Wants=seatd-check-sample.service
After=seatd-check.service
EOF
cat > "$job/units/seatd-check-sample.service" << EOF
[Unit]
Description=The check machine's peak memory held and its disk writes
DefaultDependencies=no
[Service]
ExecStart=/bin/sh $job/sample.sh $out
EOF
cat > "$job/units/seatd-check.service" << EOF
[Unit]
Description=seatd's whole check in its machine
Wants=dbus.service systemd-logind.service user@$user_id.service
After=dbus.service systemd-logind.service user@$user_id.service
[Service]
Type=oneshot
User=$user_name
Environment=HOME=$HOME USER=$user_name LOGNAME=$user_name PATH=$guest_path
Environment=XDG_RUNTIME_DIR=/run/user/$user_id DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$user_id/bus
# The machine shows the host's CPUs though its quota is a few of them, so cargo would start a compiler for each and
# hold the memory of all of them at once within the machine's cap.
Environment=CARGO_BUILD_JOBS=$cpus
ExecStart=/bin/bash $job/run.sh
StandardOutput=append:$out/out.log
StandardError=inherit
TimeoutStartSec=infinity
ExecStopPost=+/bin/bash $job/result.sh
EOF

# The supervisor runs as root beside the container and ends it when the runner is gone however it went, so a
# killed runner leaves no machine behind.
cat > "$run/supervise.sh" << 'EOF'
runner=$1 machine=$2 run=$3
shift 3
systemd-nspawn "$@" &
nspawn=$!
while kill -0 "$nspawn" 2> /dev/null; do
  if ! kill -0 "$runner" 2> /dev/null; then
    machinectl terminate "$machine" 2> /dev/null || kill -KILL "$nspawn"
    wait "$nspawn"
    rm -rf --one-file-system -- "$run"
    exit 137
  fi
  sleep 1
done
wait "$nspawn"
EOF

share=()
if [ -n "${SEATD_CHECK_SHARE:-}" ]; then
  share=("--bind=$(realpath "$SEATD_CHECK_SHARE")")
fi
# nspawn makes an overlay's mount point but not the folders above it, and the machine's own root and /tmp start
# empty, so a tree outside the host folders it is given (a landing tool's trees under /tmp, say) gets its parent as a tmpfs.
parent=()
case "$tree" in
  /home/* | /etc/* | /opt/*) ;;
  *) parent=("--tmpfs=$(dirname "$tree")") ;;
esac
units=()
for unit in "$job/units/"*; do
  units+=("--bind-ro=$unit:/etc/systemd/system/${unit##*/}")
done
say "starting a ${cpus}-CPU, ${memory_mib} MiB machine for: $command (in $tree${commit:+ at $commit})"
# The machine sits beside dockerd's containers, where a host supervisor's root helper can rank them.
# The root is a tmpfs holding the host's /usr read-only (nspawn refuses an overlay on the host's root, and a read-only
# one cannot take /run/host). /etc, /home and the tree are the host's under overlays whose writes go to the run's
# folder on disk, so nothing written in the machine reaches the host, and the host's user units stay out of it.
sudo -n bash "$run/supervise.sh" "$$" "$machine" "$run" \
  --quiet --directory=/ --volatile=yes --boot --machine="$machine" --slice=containers.slice \
  --property="MemoryMax=${memory_mib}M" --property=MemorySwapMax=0 --property="CPUQuota=$((cpus * 100))%" \
  --private-network --console=passive \
  --tmpfs="$HOME/.config/systemd/user" --tmpfs=/etc/systemd/user \
  --bind-ro="$job" --bind="$out" --bind="$run/tmp:/tmp" "${share[@]}" "${units[@]}" \
  --overlay="/etc:$run/etc:/etc" --overlay="/home:$run/home:/home" --bind-ro=/opt \
  "${parent[@]}" "${tree_layers[@]}" \
  systemd.unit=seatd-check.target systemd.show_status=no fstab=0 \
  systemd.mask=timers.target systemd.mask=paths.target \
  > "$run/nspawn.log" 2>&1 &
supervisor_pid=$!
tail --pid=$$ -n +1 -F "$out/out.log" 2> /dev/null &
tail_pid=$!

deadline=$((SECONDS + timeout_s))
while kill -0 "$supervisor_pid" 2> /dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    say "the run passed its ${timeout_s} s deadline; the machine is ended"
    exit 124
  fi
  sleep 1
done
wait "$supervisor_pid" || true
supervisor_pid=
sleep 0.3

result=$(tail -n 1 "$out/result")
if [ -z "$result" ]; then
  say "the machine ended without the check's result:"
  tail -n 20 "$run/nspawn.log" >&2 || true
  exit 70
fi
say "${result#SEATD_CHECK_RESULT }"
status=$(sed -n 's/.* exit=\([0-9]*\).*/\1/p' <<< "$result")
# What the machine kept on disk: the overlays' upper folders and its /tmp, and the largest folders in them, three
# levels down. With written_mib, which also counts what was written and deleted again, it says where a run's disk
# writes go. Each run's numbers are kept in a log of the last thousand runs, for the trial's record of what a check
# costs.
kept=$(sudo -n du -x -d 3 -m "$run/tree" "$run/git" "$run/home" "$run/etc" "$run/tmp" 2> /dev/null | sort -rn |
  head -n 8 |
  awk -v run="$run/" '{ if (index($2, run) == 1) $2 = substr($2, length(run) + 1); printf "%s%s=%sMiB", (NR > 1 ? " " : ""), $2, $1 }' ||
  true)
say "kept on disk: ${kept:-nothing}"
# What each step of the check took and what its largest process held, and its slowest test files, as check.ts prints
# them: where a run's time and memory went.
steps=$(sed -nE 's/^(ok|FAIL) +(.*[^ ]) +([0-9]+s)( +[0-9]+MiB)?$/\2=\3\4/p' "$out/out.log" 2> /dev/null |
  tr -s ' ' | paste -sd ',' - || true)
slowest=$(sed -n 's/^slowest test files: //p' "$out/out.log" 2> /dev/null | head -n 1 || true)
runs_log=${XDG_STATE_HOME:-$HOME/.local/state}/seatd-check/runs.log
mkdir -p "${runs_log%/*}"
printf '%s %s commit=%s cpus=%s memory_mib=%s %s made: %s kept: %s steps: %s slowest: %s command: %s\n' \
  "$(date '+%F %T %Z')" "${tree##*/}" \
  "$(git -C "$tree" rev-parse --short=12 "${commit:-HEAD}" 2> /dev/null || echo unknown)" "$cpus" "$memory_mib" \
  "${result#SEATD_CHECK_RESULT }" "${made:-live}" "${kept:-nothing}" "${steps:-none}" "${slowest:-none}" "$command" \
  >> "$runs_log"
tail -n 1000 "$runs_log" > "$runs_log.new" && mv "$runs_log.new" "$runs_log"
if [ -s "$out/writes.log" ]; then
  cp "$out/writes.log" "${runs_log%/*}/writes-last.log"
  say "seconds the machine wrote 32 MiB or more to disk: $(wc -l < "$out/writes.log"), $(awk '{ sum += $2 + 0 } END { print sum }' "$out/writes.log") MiB; the biggest (all in ${runs_log%/*}/writes-last.log):"
  sort -k2,2nr "$out/writes.log" | head -n 5 >&2
fi
if [ "${status:-70}" = 0 ] && [ -n "$record" ]; then
  mkdir -p "$records"
  find "$records" -type f -mmin +1440 -delete 2> /dev/null || true
  printf '%s\n' "${result#SEATD_CHECK_RESULT }" > "$record"
fi
exit "${status:-70}"
