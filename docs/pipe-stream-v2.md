# Pipe Stream v2

The launcher records normal program launches as well as managed launches. Pipe Events v1
(`--events` and `--subscribe`) keeps its endpoint, frame set, sequence and stdin observation.
Neither v2 nor a subscriber writes anything into the normal caller's stdout.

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
source, episode, seat owner, child and folder must agree. The seat name is not an ID.
The scope of this trust is the owning Unix user. Checksums detect torn or damaged data;
they are not signatures against that same user.

To choose storage explicitly, use `--stream-v2 NEW_DIR`. Give a new absolute directory
under real trusted ancestors, with room for `/stream-v2.sock` and `/actions.sock`. This
directory is the handle instead of the automatic registry. The managed launcher's storage
is chosen by the daemon. Obtain its directory and source from the authenticated launch
receipt. The daemon binds the actual seat episode to this source; the launcher uses the
preallocated source as its registration episode when that is what the daemon supplies.

## Reading

```sh
seatd-pipe --read-v2 DIR --range 1:10
seatd-pipe --read-v2 DIR --after 10
seatd-pipe --read-v2 DIR --snapshot
seatd-pipe --read-v2 DIR --snapshot 10
```

A range is inclusive. A cursor resumes at the following sequence. A snapshot projects
open turns, prompts, tasks and processes through N and is followed by N+1 onward. An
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
[protocol types](../packages/protocol/src/pipe-stream-v2.types.ts) and use the
[codec](../packages/protocol/src/pipe-stream-v2.ts) rather than guessing wire spelling.

Output includes newlines, bare CR and invalid UTF-8 (base64). Concatenate decoded output
by child and descriptor. Large lines and unfinished prompts are emitted in partial pieces;
a partial piece is not an end of line. Interception uses pipes, **not a PTY**. Programs may
change buffering or terminal detection. A caller that stops reading can backpressure
forwarding. A broken caller or a descendant keeping a descriptor open past the exit drain
allowance can cause an explicit gap. Managed capture drains independently of caller stdio.

The direct child's start and exit come from the actual spawn and wait. The tree is
**partial** on Linux and macOS. The launcher additionally samples host process facts,
checks PID lifetimes, and reports observed descendant starts, resource use when readable,
and confirmed disappearances. A short-lived helper may never be sampled. Neither an
empty snapshot nor an exit proves that no descendant survived. Handover therefore stays
false without complete containment evidence.

## Loss and recovery

The file writer syncs each frame before publication. Child exit is distinct from
`closed`. The reader reports an unsealed or torn stream as incomplete (exit 2); a
range alone cannot certify a whole launch. An append failure stops admission once
capture is unhealthy. Check health, gaps and the seal before relying on any proof.

```sh
seatd-pipe --recover-v2 DIR
```

Recovery verifies the private registration, takes the capture lease (refusing a live
writer), and truncates a torn tail at the last whole frame. It records a gap and ends
an abandoned journal **unsealed**, returning 2. Recovery never starts a program, repeats an
action, or assumes the child stopped. A sealed journal returns 0. Do not delete a journal
or its ledger while receipts or durable readers still refer to it.

See [adapters and translators](pipe-adapters-v2.md) and the
[action protocol](../apps/pipe/src/actions-v2/README.md).
