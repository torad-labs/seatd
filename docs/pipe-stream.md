# Pipe Stream v2

The launcher records normal program launches as well as managed launches. Pipe Events v1
(`--events` and `--subscribe`) keeps its endpoint, frame set, sequence and stdin observation.
The journal and subscribers read the same descriptors. Neither starts a second child or writes
anything into the normal caller's stdout.

The program comes first. A launch whose recording cannot start, or cannot go on, runs the program
all the same, says so once on stderr, and keeps the program's exit code. Only a managed launch ends
when it cannot be recorded, because its record is what a workflow accepts a result by.

## Finding a stream

```sh
seatd-pipe --name check -- /bin/echo ready
seatd-pipe --sources-v2
seatd-pipe --read-v2 --source UUID --after 0
```

The registry is a private directory named `.seatd-pipes` under `XDG_STATE_HOME` or,
when unset, `HOME`. If the base is missing or a socket would exceed the portable Unix
socket path limit, the launcher uses `seatd-pipes-UID` under the real system `/tmp`. The
latter survives launcher exit, not necessarily reboot. Set an existing, short, private
state home for persistent deployments. Each automatic launch gets a random source UUID.
Nested launches inherit the parent source in `SEATD_PIPE_PARENT_SOURCE`. This is a
lineage hint, not an action capability or proof of process ancestry.

`--sources-v2` prints NDJSON identity receipts for automatic launches. A lookup matches
the source to the private directory and verifies the registration in the launch journal:
source, episode, seat owner and folder must agree. During a model switch, `child` follows capture,
including a proposed replacement. Only the committed `driverGeneration` owns the action socket.
A rejected child's token is never offered to a caller. The seat name is not an ID.
The scope of this trust is the owning Unix user. Checksums detect torn or damaged data;
they are not signatures against that same user.

To choose storage explicitly, use `--stream-v2 NEW_DIR`. Give a new absolute directory
under real trusted ancestors, with room for `/stream-v2.sock` and `/actions.sock`. This
directory is the handle instead of the automatic registry. A directory that cannot be made this way
is refused before the program starts. When the launcher's own folder takes no journal, a program
without an adapter runs without one, and a program with one is recorded in the system's temporary
folder, and refused with the reason only when that takes none either; all of it is said on stderr.
The managed launcher's storage
is chosen by the daemon. Obtain its directory and source from the authenticated launch
receipt. The daemon binds the actual seat episode to this source; the launcher uses the
preallocated source as its registration episode when that is what the daemon supplies.

## Reading

```sh
seatd-pipe --read-v2 DIR --range 1:10
seatd-pipe --read-v2 DIR --after 10
seatd-pipe --read-v2 DIR --snapshot
seatd-pipe --read-v2 DIR --snapshot 10
seatd-pipe --read-v2 DIR --after 0 --translator filter
```

A range is inclusive. A cursor resumes at the following sequence. A snapshot projects
open turns, prompts, tasks and processes through N and is followed by N+1 onward.
`--translator` comes last and puts the frames in a consumer's own words, live or after exit: a
built-in name, or a definition as JSON. It reads only, so an action it would send goes nowhere. A
cursor past the end of a journal that is over gets a line on stderr that says where it ended, and
exit 2. An
active reader connects to the private Unix socket; after exit the reader scans the
journal. A live peer sends one JSON line: `{"mode":"range","fromSeq":1,"toSeq":10}`,
`{"mode":"after","cursorSeq":10}`, `{"mode":"snapshot","seq":10}` (seq optional), or
`{"mode":"ack","consumer":"run","seq":10}`. Acknowledging advances a watermark; it
does not authorize deletion. Slow readers are disconnected independently and resume by
cursor. All files contain private program data; neither a subscription nor a receipt
contains an action token.

A v2 frame has source, child, sequence, time and kind. Sequence is shared by all children
and both output descriptors. Each generation gets its own child number; a candidate
switch does not advance the committed driver until accepted. A rollback is another child.
The catalog and each fact carry the revision used for interpretation. See the
[protocol types](../packages/protocol/src/pipe-stream.types.ts) and use the
[codec](../packages/protocol/src/pipe-stream.ts) rather than guessing wire spelling.

Output includes newlines, bare CR and invalid UTF-8 (base64). Concatenate decoded output
by child and descriptor. A line of the journal holds at most 4 MiB. Longer output lines and
unfinished prompts are emitted in partial pieces; a partial piece is not an end of line. Interception uses pipes, **not a PTY**. Programs may
change buffering or terminal detection. A caller that stops reading can backpressure
forwarding. A broken caller or a descendant keeping a descriptor open past the exit drain
allowance can cause an explicit gap. Managed capture drains independently of caller stdio.

A program goes on when the terminal its launcher writes to closes, if it outlives the hang-up, and all it says
is still recorded. It is not told that its writes reach nobody, so one that would stop at the first failed write
runs on until it is stopped. When nobody reads the pipe the launcher writes to any more, as after `| head`, the
launcher stops reading that output, and the program's next write there fails, which ends most programs.

The direct child's start and exit come from the actual spawn and wait, and carry the coverage
**partial**. When the launcher held a terminal for the program (`--tty`), they also carry `terminal` with its `cols`
and `rows`: the program's `stdout` frames are then that terminal's bytes, what it wrote to either descriptor, and
there are no `stderr` frames. When it showed the program's windows (`--window`), they carry `window` with its `fps` and
`hasAccessibility`: the `stdout` frames are then [the recorder's lines](cli-reference.md#a-program-with-windows), and
what the program wrote to either descriptor is in `stderr` frames. Every process below it is reported when it starts and when it ends, with its command,
working directory, parent, how it ended and what it had used when that could be read. The CPU time is at
most about a second old. Memory costs far more to read, so it is read less often as a process runs on: it is at
most about as old as half the process's run and a second, and never much over 30 seconds. Memory that can no
longer be read stays as it was last read. A process that
becomes another program after it was reported gets one more `started` with the new command where the host
says so (`events`); of several changes in quick succession, macOS may tell only the last. An empty
command means the process ended before anyone could read what it was. The frame says how it was seen:

| `coverage` | How the process was seen |
|---|---|
| `events` | The host said so. On Linux (6.6 or later, outside a container) the kernel tells of every process, however short, with its exit code or signal. On macOS the kernel tells of each fork, program change and exit, and children are looked up when a fork is told of, about every 50 ms, so one that ends sooner is missed. |
| `sampled` | The launcher found it by looking every 250 ms, where the host tells nothing. Shorter ones are missed, and each keeps the command it was first seen with. When one becomes another program, its memory may still be that of the program before for up to 30 seconds. |

One listener in the daemon hears the whole machine and serves every launcher through the `processEvents` verb, so
seats do not each pay for one. A launcher with no daemon listens itself, and one whose daemon is older samples. If the
kernel reports that it had to drop events, or the daemon restarts, what runs is read again: what is gone is reported
as ended with no code, and what came and went meanwhile is missed. Neither an
empty snapshot nor an exit proves that no descendant survived. Handover therefore stays
false without complete containment evidence.

## Loss and recovery

Frames are written to the file before they are published, so they outlive the launcher. A workflow acts
only on what is on record, so for a managed program its actions, their outcomes, facts, gaps and the end are
synced to the disk first. Output and process frames are not, nor are the facts `said` and `progress`, which
can come with every line; the next synced frame covers all before it. So a power cut can lose the last of
those and nothing else, and a managed program ends with the reason when the disk is full.

Any other program matters more than its record. A sync can take many seconds while other programs keep the
disk busy, so none is made for it, except of a full file before the next one begins. The system writes the
rest out within about half a minute. A power cut can lose what came after that:

- The journal then ends early, even where `identity.json` already tells of more. What `--read-v2` reads is what
  there is.
- A launch that began, or switched models, in that time may have no matching registration left. `--sources-v2` then
  passes over it, `--read-v2 --source` and `--recover-v2` refuse it, and `--read-v2 DIR` still reads what there is. If
  `identity.json` is empty too, its files stay until you remove them.
- A workflow that [observes](program-sdk.md) such a program fails that step, or waits for what was lost until its
  deadline.

A full disk does not stop such a program: live readers and its translator still get every frame, and the journal
says what it lacks.

Child exit is distinct from `closed`. The reader reports an unsealed or torn stream as incomplete (exit 2); a
range alone cannot certify a whole launch. Check health, gaps and the seal before relying on any
proof. A `gap` says what is missing in its `reason` and `detail`:

| `reason` | Meaning |
|---|---|
| `append-failed` | The disk did not take some frames. Recording is tried again, and this gap says how many were lost. |
| `stream-incomplete` | A descriptor closed or broke before all of it was read. |
| `unreadable` | An adapter could not read some lines. They are on record as the program wrote them, and the lines after them are read. Without a `stream`, it is about a fact of the program's end that the profile has wrong. |
| `adapter-stopped` | The adapter cannot go on. The program and the recording do; no more facts follow. |
| `dropped` | Part of the journal was gone before a translator got to it, or the program, while it ran, did not take what was written to it. |
| `torn-tail` | Recovery cut an unfinished last frame. |

What is written to a program that has already ended, or that closes its input as it ends, leaves no gap and
does not change its exit code. A message among it that its adapter had taken gets the outcome `uncertain`. One
the program ends in the middle of was written while it ran, and leaves the gap it always does.

## Files and disk

A journal is one or more files. The first is `journal.ndjson`. Past 16 MiB it goes on in
`journal-SEQ-BYTES.ndjson`, named for its first sequence and for the bytes before it, so a byte
cursor stays valid when earlier files are gone. Every file begins with the catalog. Readers take all
of them as one journal; use [the naming rules](../packages/protocol/src/pipe-journal-segments.ts)
when reading the files yourself.

All journals of one folder together hold at most a tenth of the disk they could have: what is free
and what they hold already. `SEATD_PIPE_JOURNAL_BYTES` sets a fixed number of bytes instead. Past it
the oldest ended journals are removed first. That goes for the launcher's own folder, the daemon's and a program root's `workflows.pipes`,
and only for the journals they made there; in a folder you chose with `--stream-v2`, nothing but the journal itself is
managed. A program root's folder also keeps no more than its last 2,000 journals. A running one is never
removed; when the ended ones were not enough it gives up its own oldest files. A managed journal is kept for a day after its last
change, so a workflow can still read it. A reader whose place is gone starts at the oldest frame kept.

The launchers of one folder share this work: one at a time looks through it, under a lease of the folder,
and records what each journal may keep in its `sweep.json`. For five minutes that answers for the others
with the same `SEATD_PIPE_JOURNAL_BYTES`, so journals can hold more than their share until the next look.
A launcher whose journal could not be written looks at once. One that finds another looking, with nothing
recent recorded, gives up none of its own files unless `SEATD_PIPE_JOURNAL_BYTES` tells it to.

```sh
seatd-pipe --recover-v2 DIR
```

Recovery verifies the private registration, takes the capture lease (refusing a live
writer), and truncates a torn tail at the last whole frame. A whole line that this version does not
know is left alone and recovery is refused, since a later version may have written it. It records a gap and ends
an abandoned journal **unsealed**, returning 2. Recovery never starts a program, repeats an
action, or assumes the child stopped. A sealed journal returns 0. Do not delete a journal
or its ledger yourself while receipts or durable readers still refer to it. `--sources-v2` passes over
a directory it cannot read, with a line on stderr.

See [adapters and translators](pipe-drivers.md) and the
[action protocol](../apps/pipe/src/actions/README.md).
