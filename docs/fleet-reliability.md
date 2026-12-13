# Fleet reliability benchmark

Use this opt-in workload to measure how quickly a source daemon answers roster
reads and delivers a known task change while terminals are active. It is not
part of `bun run check`. The measurements below are not service-level guarantees.

## Run

Use an otherwise quiet, disposable build host with the [development
prerequisites](../CONTRIBUTING.md#prerequisites), including a working user
systemd session on Linux. Run from the repository root after installing the
pinned dependencies and building the native screen library.

| Profile | Command |
| --- | --- |
| Smoke | `bun run scripts/bench-fleet.ts --seats 3 --seconds 10` |
| Mixed load | `bun run scripts/bench-fleet.ts --seats 50 --seconds 90` |
| Full roster | `bun run scripts/bench-fleet.ts --seats 50 --seconds 300` |
| Day soak | `bun run scripts/bench-fleet.ts --seats 50 --seconds 86400` |

The default is the smoke profile. Both options take whole numbers, from 1 to
50 seats and 1 to 86,400 seconds. Startup and shutdown are outside the timed
window. Stop early with Ctrl-C. The runner handles INT, TERM and HUP, closes
its clients and waits for daemon shutdown before removing its temporary tree.
A forced kill of the runner cannot execute cleanup.

Each run creates a mode-0700 directory under `/tmp` with a private HOME,
state, token and socket. Its short name leaves room for per-seat Unix sockets
on macOS. The runner launches this checkout's daemon with the holder off. It
neither connects to an installed daemon nor installs a service. The daemon
owns the PTYs directly and drains them on termination. The only seat
program is `/bin/cat`; there is no shell, AI provider, network workload or
conversation replay. Linux still uses the daemon's normal transient user
scopes. This does not test holder survival, restart or recovery.

## Read the result

The daemon binds its socket before publishing the host token. The runner
reads the freshly published token and authenticates before launching
seats. Daemon logs and setup failures go to standard error. A failed handshake
reports the client's reason and ends the run without retrying.

A completed run writes one JSON object to standard output. Record the
revision, OS, CPU, RAM, Bun version and competing load alongside it when
comparing runs. Check
`interrupted`, `disconnected`, `daemonExit`, sample counts and errors before
comparing percentiles. A failed setup, interrupted run, lost connection,
nonzero daemon exit, operation error or empty operation fails the command.

| Operation | What a successful sample means |
| --- | --- |
| `status` | Round-robin read returned the named seat without an exit. |
| `list` | The roster returned the requested number of seats with none exited. |
| `write` | The daemon accepted a numbered line for a real PTY. This is not a screen-paint acknowledgement. |
| `alert` | A fleet watch delivered the synthetic task's change and the expected new state. |

Status, list and write each target ten calls per second on independent
authenticated connections. In each group of three seats the second receives
no writes. The others take turns echoing lines. The first seat also has one
synthetic assignment. Once a second the host alternates it between blocked
and working, independent of terminal output. Each probe takes a fresh cursor,
then starts a watch and mutation on separate connections. Alert time runs
from that start to decoding the matching watch reply, not from the daemon's
wall clock. Unrelated events advance the cursor. A watch with `isReset: true`,
a missed event within two seconds or a failed mutation counts as an error.

Each stream allows one outstanding sample. Slow replies reduce the achieved
rate rather than creating a backlog. `elapsedMs` includes the final in-flight
samples and pacing interval. `perSecond` counts successes over that elapsed
time; it measures delivered throughput at this load, not maximum capacity.
`p50Ms`, `p95Ms` and `p99Ms` are nearest ranks among successful calls only,
or null without samples. Streaming histograms round to three significant
digits with a one-microsecond floor; no individual sample history is kept.
Small smoke samples are for checking the setup, not estimating tail latency.

`daemonCpuUs` and `daemonMaxRssBytes` are Bun's subprocess resource readings
after exit, or null if unavailable. They include startup and shutdown, not a
simultaneous sum across the fleet. A high-water mark alone cannot establish
steady memory use or rule out a leak.

## Mixed-load sample

A Linux run on December 13, 2026 used the schema-22 integration build before
the final recovery and accounting changes, Bun 1.4.5, 50 local PTYs (33 receiving
writes) and a 90-second window on a shared build host.
All 2,726 operations succeeded. The clients stayed connected and the private daemon
exited cleanly. Durations are in milliseconds.

| Operation | Successes | Errors | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Status | 876 | 0 | 31.9 | 44.8 | 70.4 |
| List | 879 | 0 | 1.83 | 7.62 | 38.3 |
| Write | 881 | 0 | 0.536 | 6.6 | 31.7 |
| Synthetic alert | 90 | 0 | 15 | 128 | 1,100 |

The daemon used 38.4 CPU seconds and peaked at 148.3 MiB RSS.

### After the recovery and accounting changes

The same 90-second profile on December 13 used the updated schema-22 sources,
including pipe adoption lineage and intervention history. All 2,765 operations
succeeded, with no disconnects or interruption and a clean daemon exit.

| Operation | Successes | Errors | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Status | 891 | 0 | 42.2 | 51.1 | 66.2 |
| List | 891 | 0 | 2.67 | 5.17 | 22.6 |
| Write | 893 | 0 | 2.45 | 37.3 | 40.5 |
| Synthetic alert | 90 | 0 | 23.1 | 36.4 | 85.2 |

The daemon used 57.4 CPU seconds and peaked at 157.0 MiB RSS. CPU and write
latency were higher in this sample. Both samples used a shared host, not a
controlled comparison. With 90 alerts, p99 is the slowest observed alert.
Neither run measures AI provider latency, actual charges or day-long stability.
