# Pipe Events v1

Pipe Events lets several applications observe one program without competing for its output.
It is a read-only local stream, separate from the daemon's content-free `subscribe` verb
and from the optional on-disk `--record` format. No database or network service is required.

## Try it with non-sensitive data

Choose a short absolute path for a **new** directory in a trusted location. Use a physical path without symlink components (on macOS use `/private/tmp` instead of `/tmp`). In one terminal:

```bash
seatd-pipe --events /tmp/pipe-example -- /bin/cat
```

In another terminal under the same account, while the program is running:

```bash
seatd-pipe --subscribe /tmp/pipe-example
```

Type a line into the first terminal, then send EOF. The first terminal retains the program's
output. The second sees lifecycle events and both byte streams in newline-delimited JSON.
Multiple readers can connect at once. Connect before giving a short-lived child its input;
there is no archive after the launcher exits.

**Sensitive content.** Opt in only with permission to observe the actual input, output and errors.
Any local process with access as the owner can read them. The launcher doesn't add argv, environment,
names or tokens to the envelope, but the bytes themselves can contain secrets. Base64 is reversible.
The observer is not a training dataset. Collection, consent, filtering, retention and export belong
to the consuming application. Existing sessions do not start publishing on upgrade.

## Implement a consumer

Connect to the Unix stream socket `DIR/events.sock` in the launcher's new private directory.
Send nothing. Each frame is one UTF-8 JSON object followed by LF (at most 24,576 bytes including LF).
Socket reads are not frame boundaries. Use the incremental decoder in
[`@seatd/protocol/pipe-events`](../packages/protocol/src/pipe-events.ts) or implement the following contract:

```json
{"v":1,"run":"6b201a95-78a4-478f-9ec6-1963fa22232d","seq":2,"at":1797350400000,"kind":"data","child":1,"stream":"stdout","base64":"aGkK"}
```

Every frame carries `v`, `run` (one UUID per launcher), `seq` (one-based across that run),
`at` (Unix milliseconds) and `kind`. Use sequence, not wall time, for observation order.
A new process gets a fresh one-based `child` within the run, even on replacement or PID reuse.

| Kind | Other fields | Meaning |
|---|---|---|
| `started` | `child`, `pid` | The launcher spawned a process. This does not assert agent readiness. |
| `data` | `child`, `stream`, `base64` | At most 12,288 bytes of stdin, stdout or stderr, in standard padded base64. |
| `incomplete` | `child`, `stream` | Capture of that stream cannot be certified, e.g. a cancelled drain. |
| `exited` | `child`, `code`, `signal` | This child ended. One of the last two fields is null. A replacement may follow. |
| `closed` | `code` | Final launcher exit status, not a success receipt for any particular request. |

Each new reader gets up to the last 1,024 whole events or 128 KiB, whichever is smaller,
then live events. The server accepts up to 16 readers. A reader that sends bytes, closes its
write side or falls behind its own 256 KiB / 1,024-line pending queue is disconnected. It cannot
hold up another observer or the child.

After the program exits, the launcher keeps forwarding each of its output streams until that
stream ends. It gives a stream up, and marks it `incomplete`, only when a descendant still holds
it open: once the launcher has waited 2 s in total for more output on it, or once 16 MiB more of
it has arrived after the exit. Time spent delivering to the caller is not waiting, so a caller
that is slow to read loses nothing and the launcher's own exit waits for it. The launcher then
allows a final 500 ms for queued delivery to readers. Once the program has exited, nothing more
reaches its stdin: a descendant that kept that pipe reads end-of-file, and a write that was still
going at the exit is marked `incomplete`.

A caller that is slow to read one of the launcher's output streams holds back that stream only:
the other stream, signals and the event stream keep moving. A caller's terminal that closes ends
neither stream; a caller's pipe that nobody reads any more ends that one, marked `incomplete`.

Start a subscriber while the program is still running. One that connects in the instant the
launcher finishes can fail to connect and exit 1.

The fresh directory is mode 0700 and its socket is 0600. Use a short path (at most 103 UTF-8 bytes
including `/events.sock`); pre-existing directories and symlink components are refused.
`seatd-pipe --subscribe` reads only a directory and socket that belong to the current user alone,
reached through no symlink, so another user cannot pass off a stream as a launcher's.

Deduplicate reconnects by
`(run,seq)`. A first sequence greater than one means the start was evicted. Reject gaps,
unexpected versions or run changes, partial final lines and EOF without `closed`. Treat
`incomplete` as data loss. Never silently join partial observations into a complete example.
The subscriber exits 0 for a complete observation, 1 on invalid data or I/O failure,
2 for an incomplete stream or invalid command usage, and 3 for a clean end after missing a prefix.
Read the child's status from `exited`, not the subscriber's exit code.

## Translate at the edge

Keep a decoder per `(run,child,stream)`. Decode each base64 chunk independently, and feed
the resulting bytes into that decoder. For example, an NDJSON adapter can accumulate bytes
up to LF, parse each complete record and map the agent's title update to an application's
title event. Impose a size limit suited to the source protocol. Do not parse one JSON object per
`data` event: a record, a UTF-8 character or a binary value may span many chunks. Flush any final
bytes on `exited`; never join them to a replacement. Treat child output as data, not as commands.

For example, a local dashboard that only needs byte counts and process status can consume
the subscriber's stdout and discard content. This Bun example uses the workspace package.
The dashboard should also check the subscriber's exit status.

```ts
import { PipeEventDecoder } from "@seatd/protocol/pipe-events";

const decoder = new PipeEventDecoder();
for await (const chunk of Bun.stdin.stream()) {
  const { events, failure } = decoder.push(chunk);
  if (failure) throw new Error(failure.reason);
  for (const event of events) {
    if (event.kind === "data") {
      const count = Uint8Array.fromBase64(event.base64).byteLength;
      console.log(event.child, event.stream, count);
    } else if (event.kind === "exited") {
      console.log(event.child, "exit", event.code ?? event.signal);
    }
  }
}
const end = decoder.finish();
if (end.failure || end.hasIncompleteStream || !end.isClosed || end.omittedPrefixCount) {
  throw new Error("Incomplete observation");
}
```

Input is observed after a write to the program's stdin, including daemon-inserted lines. That
does not prove the program processed it. Output is observed at the child boundary before the
launcher's Desktop filtering or synthetic additions. Each stream retains byte order; separate
OS pipes provide no universal ordering of writes. With `--events`, inherited streams become pipes,
so programs that detect a terminal or depend on terminal buffering may behave differently.

This boundary is the program the launcher actually spawns, which may itself be a translator.
It cannot see internal agent state, private traffic behind that translator, or descendants'
I/O redirected elsewhere. A PID or observed task name is never authority to stop a task.
