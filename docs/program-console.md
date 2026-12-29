# Program console

Run `seatd console` from the daemon owner's login session. It uses the normal
root lookup. For another private root, use `seatd console --root /absolute/path`.
To answer choices under a policy role, append `--role ROLE`. In a source tree
use `bun run apps/cli/src/cli/seatd-entry.ts console` with the same options.

Start seatd first. The console requires a matching daemon with integrated
program support. The v0.4.0 daemon and its separate program socket are not
compatible. Keep active runs on their original runtime. Try the matching
CLI and daemon on a fresh private root before moving work; see
[operations](../wiki/Operations.md). Seat and attach sessions cannot open the console.

Open the full URL printed in the terminal on the same machine. The server
binds only to 127.0.0.1 on a randomly assigned port. The part after `#` is a
private bearer credential for this session, not a daemon token. Anyone with
the URL and access to this listener can read private run data and act as the
owner. Don't share the URL, log it, forward the port or put it behind a proxy.

The fragment stays in the address bar for reload. Browser history and
terminal scrollback may retain it. Stop the console to revoke access.

## Follow a run

Search by name, run, batch or relationship. Counts cover the filtered roster, not just the visible page. Expand a batch to choose a named slot. Human menus and problem runs
come first. Select a node to inspect its relationships. Drag the map or use
arrow keys, zoom with + and −, and press Home to fit. Focus path shows a
neighborhood of up to 9 nodes; Show all restores the graph. Locate a node
by name to see it at reading size.

The graph distinguishes plan edges from transitions recorded on the selected
25-event page. A receipt completes an action attempt, not necessarily the run.
Use the slider, an event or a cause link to move through history. Live returns
to the current head. The overview refreshes every five seconds while visible;
historical selection stays fixed. A closed run with a complete trace can distinguish a branch not taken
from missing evidence. The inspector describes the last recorded activity;
expand Raw details for the underlying fields. Missing evidence is not
permission to retry.

## Act on the current run

Return to Live before changing work. View choices presents the daemon's
menu. Callbacks & seats lists currently available callbacks and verified
terminal instances. Supply a JSON object for a callback or plain text for
a seat. The form stays open while the run moves on; press the button again
to read the current list. Confirm the run, destination and content. A queued message is not
a receipt. Service endpoints and seats without a verified run binding are
not message targets. Stop run requests cancellation, not immediate cleanup.

Reads use a read-only snapshot of the journal. Menu, selection and cancellation
requests go through the running daemon, not SQL. With no role argument, the
host answers policy menus. To answer as a particular role, use --role with its name
(for example, `editor`); the console reads that role's token from the same
root. This is **not** a restricted role view. Reading the journal and cancelling
a run still require host access. Check the run and choice before confirming.

During a daemon restart, leave the console running. The next refresh will reconnect on the same root. If a request was interrupted, inspect the run before
acting again; the console does not resubmit actions automatically. Stop the
console with Ctrl-C. Starting it again prints a new private URL.

### Reading the flow

Read from left to right. The map gives the recorded path priority; a return
line represents a cycle, not a page break. Terminal results share the last
column. A callback is an input port, not necessarily a person. Only a
decision identified as human is shown as a person.
