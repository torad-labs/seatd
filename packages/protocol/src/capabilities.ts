import type { BuildIdentity } from "./build-identity.ts";
import { PROTOCOL_VERSION_1 } from "./protocol-version.ts";

/**
 * The capability strings the core's hello advertises. The legacy's four are ordered exactly as
 * `server/SocketServer.kt` declares them, and a client compares the list literally
 * (`server/ProtocolHelloTest.kt` in the legacy's tests at commit `7bbbbca`), so the order is part of the wire. An
 * extension's own capability is not here: the extension names it, and the hello lists it after these.
 */
export const ISOLATED_SEATS_CAPABILITY = "isolated-seats-v1";

export const CAPABILITY = {
  attachEventDiverged: "attach-event-diverged",
  attachStream: "attach-stream",
  viewportAttach: "viewport-attach",
  writeEnc: "write-enc",
  fleetLifecycle: "fleet-lifecycle",
  fleetMessaging: "fleet-messaging",
  fleetStatus: "fleet-status",
  tokenIdentify: "token-identify",
  exitDetail: "exit-detail",
  seatLifecycle: "seat-lifecycle",
  seatMessaging: "seat-messaging",
  seatStatus: "seat-status",
  killEpisodeLabel: "kill-episode-label",
} as const;

export type Capability = (typeof CAPABILITY)[keyof typeof CAPABILITY];

/**
 * Protocol 1's frozen capability list, byte-identical to the legacy hello. The daemon does not send
 * it alone: the port's order starts with it, so the four a protocol 1 client reads keep their
 * positions however many the port appends.
 */
export const PROTOCOL_1_CAPABILITIES: readonly Capability[] = Object.freeze([
  CAPABILITY.attachEventDiverged,
  CAPABILITY.attachStream,
  CAPABILITY.viewportAttach,
  CAPABILITY.writeEnc,
]);

/**
 * The port's capabilities, in its order: the hello's first thirteen places. The three fleet capabilities,
 * then the evaluation layer's, then the fleet three under seatd's names, then `kill-episode-label` were
 * appended, never inserted, so a protocol 1 client reading the first four positions sees what it
 * saw before. The `fleet-*` strings keep their places for the
 * clients that read them. The list is frozen: a capability added since is written in its verb's file
 * with the place it takes after these, and the hello lists it there (`verbs.ts`, `VERB_CAPABILITIES`).
 *
 * `kill-episode-label` says `kill` reads an `episodeLabel`. A daemon without it parses `kill` with
 * the seat alone and ignores the label, so it would kill whichever seat holds the name: a client
 * sends the label only when this string is in the hello.
 */
export const PORT_CAPABILITIES: readonly string[] = Object.freeze([
  ...PROTOCOL_1_CAPABILITIES,
  CAPABILITY.fleetLifecycle,
  CAPABILITY.fleetMessaging,
  CAPABILITY.fleetStatus,
  CAPABILITY.tokenIdentify,
  CAPABILITY.exitDetail,
  CAPABILITY.seatLifecycle,
  CAPABILITY.seatMessaging,
  CAPABILITY.seatStatus,
  CAPABILITY.killEpisodeLabel,
]);

/**
 * Whether a hello's capabilities offer `capability`: the string itself, or, for a seatd name, the old
 * name an older daemon advertises in its place (`fleet-*` vs `seat-*`). A client asks by the seatd name,
 * and either one in the hello answers.
 */
export function isCapabilityAdvertised(advertised: readonly string[], capability: string): boolean {
  const formerCapabilityName: Readonly<Partial<Record<string, string>>> = Object.freeze({
    [CAPABILITY.seatLifecycle]: CAPABILITY.fleetLifecycle,
    [CAPABILITY.seatMessaging]: CAPABILITY.fleetMessaging,
    [CAPABILITY.seatStatus]: CAPABILITY.fleetStatus,
  });
  const former = formerCapabilityName[capability];
  return advertised.includes(capability) || (former !== undefined && advertised.includes(former));
}

/**
 * The hello's capabilities with the given ones offered after the port's: the port's, in its order, then
 * each offered one it does not name, in the order offered, each string once. The daemon offers the
 * table's added capabilities, then each running extension's.
 */
export function helloCapabilities(offered: readonly string[]): readonly string[] {
  return Object.freeze([
    ...new Set([
      ...PORT_CAPABILITIES,
      ...offered.filter((capability) => !PORT_CAPABILITIES.includes(capability)),
    ]),
  ]);
}

/** How `write` may encode its `bytes` argument (`server/Dispatch.kt:745-752`). Absent means UTF-8 text. */
export const WRITE_ENCODING = {
  latin1: "latin1",
  base64: "base64",
} as const;

export type WriteEncoding = (typeof WRITE_ENCODING)[keyof typeof WRITE_ENCODING];

/** Advertised in the hello as `writeEnc`, in the legacy's order. */
export const WRITE_ENCODINGS: readonly WriteEncoding[] = Object.freeze([
  WRITE_ENCODING.latin1,
  WRITE_ENCODING.base64,
]);

export function isWriteEncoding(value: unknown): value is WriteEncoding {
  return value === WRITE_ENCODING.latin1 || value === WRITE_ENCODING.base64;
}

/**
 * The builds a daemon names in its hello: its own, and its terminal holder's. The holder keeps the build it started
 * with across daemon upgrades on purpose (it holds every terminal), so the two can differ, and the hello says so.
 */
export interface HelloBuilds {
  readonly daemon: BuildIdentity;
  /** The holder's build; null for a holder whose welcome named none, being older; undefined with no holder now. */
  readonly holder: BuildIdentity | null | undefined;
}

/**
 * The hello's `result`. It is the reply to the token frame, not to a verb
 * (`server/SocketServer.kt:460-470`). `authenticated` and `protocolVersion` keep their wire
 * spelling here because this object is serialized as-is. The builds follow the legacy's four keys, which keep their
 * bytes and order, so a client that reads only those, as every one built before them does, reads the same hello.
 */
export interface HelloResult {
  readonly authenticated: true;
  readonly protocolVersion: typeof PROTOCOL_VERSION_1;
  readonly capabilities: readonly string[];
  readonly writeEnc: readonly WriteEncoding[];
  readonly builds: HelloBuilds;
}

/** Builds the hello the daemon replies with. Defaults to the port's list; the daemon passes its whole own. */
export function buildHelloResult(
  builds: HelloBuilds,
  capabilities: readonly string[] = PORT_CAPABILITIES,
): HelloResult {
  return {
    authenticated: true,
    protocolVersion: PROTOCOL_VERSION_1,
    capabilities,
    writeEnc: WRITE_ENCODINGS,
    builds,
  };
}
