/*
 * The holder protocol: what the feature daemon, the controller, and the terminal holder say to each other over
 * `holder.sock` (docs/architecture.md). Pure data and functions, no I/O, like `@seatd/protocol`.
 *
 * A frame is a 4-byte big-endian length of what follows, a 1-byte kind, and a payload. A control frame's payload
 * is a UTF-8 JSON object. The three byte-carrying kinds carry a 4-byte big-endian terminal id and then raw bytes,
 * so output is never encoded as JSON. A whole frame, its length included, is at most 4 MiB.
 *
 * Each kind has the number below, which never changes and is never reused. A reader reads past a kind it does not
 * know and ignores fields it does not know, so a message grows only by optional fields at its end, and a breaking
 * change takes a new capability.
 *
 * | Number | Kind           | From       | Payload                                                                  |
 * |-------:|----------------|------------|--------------------------------------------------------------------------|
 * |      1 | `hello`        | controller | `{ protocol: 1, token, capabilities }`                                   |
 * |      2 | `welcome`      | holder     | `{ protocol: 1, capabilities, holder: { pid, instance, startedAt }, replayBytes, build }` |
 * |      3 | `refused`      | holder     | `{ reason }`                                                             |
 * |      4 | `superseded`   | holder     | `{}`                                                                     |
 * |      5 | `terminal`     | holder     | `{ id, pid, cols, rows, tag, spawnedAt, offset, exit?, replay: { cols, rows, isTruncated } }` |
 * |      6 | `replayData`   | holder     | terminal id, bytes                                                       |
 * |      7 | `replayResize` | holder     | `{ id, cols, rows }`                                                     |
 * |      8 | `replayEnd`    | holder     | `{ id }`                                                                 |
 * |      9 | `heldEnd`      | holder     | `{}`                                                                     |
 * |     10 | `spawn`        | controller | `{ request, argv, cwd, env, cols, rows, terminalName, tag }`             |
 * |     11 | `spawned`      | holder     | `{ request, id, pid }`                                                   |
 * |     12 | `spawnFailed`  | holder     | `{ request, reason }`                                                    |
 * |     13 | `data`         | holder     | terminal id, bytes                                                       |
 * |     14 | `exited`       | holder     | `{ id, code, signal }`, each of `code` and `signal` a value or `null`    |
 * |     15 | `write`        | controller | terminal id, bytes                                                       |
 * |     16 | `resize`       | controller | `{ id, cols, rows }`                                                     |
 * |     17 | `signal`       | controller | `{ id, signal }`                                                         |
 * |     18 | `checkpoint`   | controller | `{ id, offset, cols, rows, screen }`, `screen` in base64                 |
 * |     19 | `release`      | controller | `{ id }`                                                                 |
 * |     20 | `detach`       | controller | `{}`                                                                     |
 * |     21 | `stopping`     | holder     | `{ deadlineMs }`                                                         |
 * |     22 | `observeWait`  | controller | `{ request, id, pid, startIdentity, holderInstance }` (terminal-wait-v1) |
 * |     23 | `waitObserved` | holder     | correlation fields plus `{ sampledAt, cpuTicks, hasTerminalInputWait, reason }` |
 * |     24 | `stopExact`    | controller | `{ request, id }` (exact-stop-v1)                                        |
 * |     25 | `stopAnswered` | holder     | `{ request, id, delivered }`                                             |
 *
 * Kind 26, `outputGap` (holder to controller, output-gap-v1): `{ id }` precedes the remaining output
 * or exit when this controller missed bytes from that terminal. Only a new hand-over restores continuity.
 *
 * `build` in `welcome` is the holder's build identity (`@seatd/protocol/build-identity`), which a holder built before
 * it leaves out: a controller reads its absence as an older build, never as a refusal.
 *
 * Kind 0 is never a frame. `exit` in a `terminal` frame is `{ code, signal }` as in `exited`, and is left out while
 * the process runs.
 */

const FRAME_KINDS = {
  hello: 1,
  welcome: 2,
  refused: 3,
  superseded: 4,
  terminal: 5,
  replayData: 6,
  replayResize: 7,
  replayEnd: 8,
  heldEnd: 9,
  spawn: 10,
  spawned: 11,
  spawnFailed: 12,
  data: 13,
  exited: 14,
  write: 15,
  resize: 16,
  signal: 17,
  checkpoint: 18,
  release: 19,
  detach: 20,
  stopping: 21,
  observeWait: 22,
  waitObserved: 23,
  stopExact: 24,
  stopAnswered: 25,
  outputGap: 26,
} as const;

const SIGNALS = [
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGTERM",
  "SIGKILL",
  "SIGUSR1",
  "SIGUSR2",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGWINCH",
] as const;

const SIGNAL_NAMES: readonly string[] = SIGNALS;

function _isFrameKindName(name: string): name is keyof typeof FRAME_KINDS {
  return Object.hasOwn(FRAME_KINDS, name);
}

const KIND_NAME_BY_NUMBER: ReadonlyMap<number, keyof typeof FRAME_KINDS> = new Map(
  Object.keys(FRAME_KINDS)
    .filter(_isFrameKindName)
    .map((name: keyof typeof FRAME_KINDS): [number, keyof typeof FRAME_KINDS] => [FRAME_KINDS[name], name]),
);

/** Each frame kind's number, as the table at the top of this file gives it. */
export const HOLDER_FRAME_KIND: typeof FRAME_KINDS = FRAME_KINDS;

/** A frame kind's name, as the table gives it. */
export type HolderFrameKindName = keyof typeof FRAME_KINDS;

/** The name of a frame kind's number, or undefined for a number the table does not hold. */
export function holderFrameKindName(kind: number): HolderFrameKindName | undefined {
  return KIND_NAME_BY_NUMBER.get(kind);
}

/** The one holder protocol version there is. `hello` and `welcome` carry it, and a holder refuses any other. */
export const HOLDER_PROTOCOL_VERSION = 1;

/** A challenge and an authentication tag precede control; neither is a terminal data frame. */
export const PROTECTED_CONTROL = "protected-control-v1";
export const CONTROL_CHALLENGE = 27;
export const CONTROL_TAG = 28;

export const OUTPUT_GAP_CAPABILITY = "output-gap-v1";
export const TERMINAL_WAIT_CAPABILITY = "terminal-wait-v1";
/**
 * `stopExact` and its answer. A holder offers it when its terminals can kill the very process they hold, through the
 * handle that spawned it and never through a number a later process may have been given.
 */
export const EXACT_STOP_CAPABILITY = "exact-stop-v1";
/** Additional requests are sent only after the holder advertises their capability. */
export const HOLDER_CAPABILITIES: readonly string[] = Object.freeze([
  TERMINAL_WAIT_CAPABILITY,
  EXACT_STOP_CAPABILITY,
  OUTPUT_GAP_CAPABILITY,
  PROTECTED_CONTROL,
]);

/**
 * The holder's two files in seatd's root (`docs/architecture.md`). The root itself is found by the rule every reader
 * shares, `chooseRoot` in `@seatd/protocol/root-folder`, and a file in it is `pathInRoot(root, name)`.
 */
export const HOLDER_ROOT_FILE: Readonly<{ socket: "holder.sock"; token: "holder.token" }> = Object.freeze({
  socket: "holder.sock",
  token: "holder.token",
});

/** The length prefix: 4 bytes, big-endian, counting the kind and the payload after it. */
export const FRAME_LENGTH_BYTES = 4;

/** The kind: one byte, after the length. */
export const FRAME_KIND_BYTES = 1;

/** A byte-carrying frame's terminal id: 4 bytes, big-endian, at the start of its payload. */
export const TERMINAL_ID_BYTES = 4;

/** A whole frame, its length prefix included, is at most 4 MiB. */
export const MAX_HOLDER_FRAME_BYTES: number = 4_194_304;

/** The most bytes one `data`, `replayData` or `write` frame carries: 4 MiB less the length, the kind and the id. */
export const MAX_FRAME_DATA_BYTES: number =
  MAX_HOLDER_FRAME_BYTES - FRAME_LENGTH_BYTES - FRAME_KIND_BYTES - TERMINAL_ID_BYTES;

/** The highest terminal id: the id travels as an unsigned 32-bit integer. Ids start at 1. */
export const MAX_TERMINAL_ID: number = 0xff_ff_ff_ff;

/** The most columns or rows a terminal has: a window size is two unsigned 16-bit integers. */
export const MAX_GRID_EXTENT: number = 0xff_ff;

/**
 * The signals `signal` may send: the ones the `signal` verb allows (the feature daemon's
 * `server/signal-table.policy.ts`, `SEAT_SIGNALS`). A process may still die of any other, and `exited` names it.
 */
export const HOLDER_SIGNALS: typeof SIGNALS = SIGNALS;

export type HolderSignal = (typeof SIGNALS)[number];

/** Whether a name is one of the signals `signal` may send. */
export function isHolderSignal(name: string): name is HolderSignal {
  return SIGNAL_NAMES.includes(name);
}
