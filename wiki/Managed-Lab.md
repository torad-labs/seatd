# Run commands, services and attended programs

Use a scratch root with the matching daemon, CLI, pipe launcher and screen library. The label program uses `tr` and `grep`; the catalog uses Bun. Use a separate shell for this lab, not a seat with inherited authority. Choose a short root path for Unix sockets.

## Start one private daemon

From the checkout, open a shell in `examples/programs`. Use the installed multi-call executable. The following runs in the foreground. Copy the printed root to a second shell in the same directory.

```sh
umask 077
ROOT=$(mktemp -d /tmp/labels.XXXXXXXX)
printf 'ROOT=%s\n' "$ROOT"
SEATD_ROOT="$ROOT" SEATD_TERMINAL_HOLDER=off SEATD_MANAGED_LAUNCHER="$(command -v seatd-pipe)" seatd daemon
```

The disposable lab disables PTY retention; leave normal installations alone. In the second shell set `ROOT` to the printed path. Keep the root explicit on every live command.

```sh
seatd --root "$ROOT" doctor
seatd --root "$ROOT" run dispatch.ts ab-123 --id first
seatd --root "$ROOT" run dispatch.ts ab-12 --id second
seatd --root "$ROOT" inspect first
seatd --root "$ROOT" inspect second
```

The first run should reach success, the second failure. If either is waiting, check which command owns the outstanding operation. Compare [the offline reports](Dispatch.md) with what the executable produced.

## Borrow a catalog

```sh
seatd --root "$ROOT" run service.ts AB-123 --id aisle1
seatd --root "$ROOT" run service.ts ZZ-999 --id aisle2
seatd --root "$ROOT" inspect aisle1
seatd --root "$ROOT" inspect aisle2
```

The [catalog](https://github.com/torad-labs/seatd/blob/main/examples/programs/catalog.ts) reads newline-delimited JSON until its input closes. The first lookup returns aisle A7. The second returns Missing. Each client borrows capacity and asks for a specific revision. The provider reports the revision it actually served. Closing one lookup releases its ticket, not another client's work.

## Wait for a person

```sh
(umask 077; set -C; bun -e 'console.log(crypto.randomUUID())' >"$ROOT/editor.token")
seatd --root "$ROOT" run attended.ts "Parcel label" --id proof1
seatd --root "$ROOT" choose proof1 --role editor
```

Once the menu is ready, copy its identity, revision and checkpoint into a [selection](Observers.md) using an offered option (`accept` or `reject`). Save it as `selection.json`.

```sh
seatd --root "$ROOT" choose proof1 selection.json --role editor
seatd --root "$ROOT" inspect proof1
```

A stale choice does not decide a new revision. Stop any unfinished lab runs with `seatd --root "$ROOT" stop ID`. After retirement, interrupt only the foreground lab daemon. Keep the directory if you need the journal; it can contain private data.

## Rehearse the other paths offline

From the same examples directory, use `seatd test attended.ts accepted.json` to supply a selection without a live editor. Use `seatd test service.ts missing.json` to exercise the absent-item path. These fixtures test decisions, not process startup or provider identity.
