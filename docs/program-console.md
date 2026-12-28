# Program console

From a source checkout, run this in the daemon owner's login session:

```sh
bun run apps/programs/src/console.ts /absolute/path/to/daemon-root [ROLE]
```

Replace the path with the **existing private runtime directory** containing
`host.token` and `workflows.sqlite`, not a project directory or the database
file. The root is required even when a default is configured. Start seatd
first. Seat and attach sessions cannot open the console.

Open the full URL printed in the terminal on the same machine. The server
binds only to 127.0.0.1 on a randomly assigned port. The part after `#` is a
private bearer credential for this session, not a daemon token. Anyone with
the URL and access to this listener can read private run data and act as the
owner. Don't share the URL, log it, forward the port or put it behind a proxy.

Browse the run list and open a run to inspect its recorded state and history.
Reads use a read-only snapshot of the journal. Menu, selection and cancellation
requests go through the running daemon, not SQL. With no role argument, the
host answers policy menus. To answer as a particular role, append its name
(for example, `editor`); the console reads that role's token from the same
root. This is **not** a restricted role view. Reading the journal and cancelling
a run still require host access. Check the run and choice before confirming.

During a daemon restart, leave the console running. Refresh once the daemon
is back on the same root. If a request was interrupted, inspect the run before
acting again; the console does not resubmit actions automatically. Stop the
console with Ctrl-C. Starting it again prints a new private URL.
