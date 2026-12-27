/**
 * Every number the codec, the frame guard and the connection layer read, as a named constant
 * (`docs/architecture.md`). Each legacy pointer below is relative to
 * `legacy/src/jsMain/kotlin/ai/torad/fleet/seatd/` at commit `7bbbbca`, the last that holds it.
 *
 * The daemon's own caps are not here. Observers per seat, live seats, attach tokens and the shutdown
 * drain are daemon policy that an operator or the config can change, and no client reads them, so
 * each default sits beside the code that enforces it.
 */

/** The length prefix is 4 bytes, big-endian (`server/Framing.kt:10`). */
export const FRAME_HEADER_BYTES = 4;

/** A legal Wire-1 length always starts with zero. P selects one bounded program exchange instead. */
export const PROGRAM_PREFACE = 0x50;

/** A frame body is at most 256 KiB. The encoder refuses to emit one larger (`server/Framing.kt:23`). */
export const MAX_FRAME_BYTES: number = 262_144;

/** Nesting deeper than this is a policy violation, not a parse problem (`server/FrameGuard.kt:68`). */
export const MAX_JSON_DEPTH = 64;

/** The guard's traversal budget, counted in visited nodes (`server/FrameGuard.kt:69`). */
export const MAX_JSON_NODES = 100_000;

/** Connections that have not sent their token yet (`server/SocketServer.kt:91`). */
export const MAX_UNAUTHENTICATED_CONNECTIONS = 32;

/** A peer has this long to send its token (`server/SocketServer.kt:88`). */
export const AUTH_DEADLINE_MS = 5000;

/** A half-written frame has this long to finish. The deadline does not slide (`server/SocketServer.kt:89,299`). */
export const INCOMPLETE_FRAME_DEADLINE_MS = 5000;

/** Re-armed by traffic in either direction, suspended while streaming (`server/SocketServer.kt:90,262`). */
export const AUTHENTICATED_IDLE_TIMEOUT_MS = 300_000;

/** Inbound bytes buffered across every connection, 2 MiB (`server/SocketServer.kt:92`). */
export const MAX_INBOUND_BUFFER_BYTES: number = 2_097_152;

/** The inbound budget's tail only authenticated peers may spend: 256 KiB (`server/SocketServer.kt:1568`). */
export const RESERVED_INBOUND_BUFFER_BYTES: number = 262_144;

/** Outbound bytes buffered for one connection before it is destroyed, 4 MiB (`server/SocketServer.kt:99`). */
export const MAX_OUTBOUND_BUFFER_BYTES: number = 4_194_304;

/** An attach observer's queue, in bytes, before it diverges: 512 KiB (`server/SocketServer.kt:107`). */
export const MAX_OBSERVER_QUEUE_BYTES: number = 524_288;

/** An attach observer's queue, in frames, before it is told it diverged (`server/SocketServer.kt:112`). */
export const MAX_OBSERVER_QUEUE_FRAMES = 256;

/** Frames one chunk may carry before the connection is destroyed (`server/SocketServer.kt:178`). */
export const MAX_FRAMES_PER_CHUNK = 1024;

/** Verb frames queued for one connection before new requests are refused (`server/SocketServer.kt:118`). */
export const MAX_QUEUED_VERB_FRAMES = 256;
