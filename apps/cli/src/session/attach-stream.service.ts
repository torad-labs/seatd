import type { ClientFailure } from "@seatd/client/client-failure";
import { type AttachRequest, createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AttachAck } from "@seatd/protocol/messages.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import { readAttachAck } from "@seatd/protocol/verb-results-streams";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import type { TerminalDimensions, TtyPort } from "../adapters/tty/tty.adapter.ts";
import { CANONICAL_TIER, fitToTier, VIEWPORT_TIER } from "./seat-size.policy.ts";

interface InitialWindow {
  readonly seat: string;
  readonly isRawTransport: boolean;
  readonly isReadOnly?: boolean;
  readonly dimensions: TerminalDimensions | undefined;
}

const EXPECTED_SIZE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EBADF",
  "ENOTTY",
  "EIO",
  "ENXIO",
  "ENODEV",
]);

function isExpectedSizeError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return EXPECTED_SIZE_CODES.has(error.code);
  }
  return false;
}

/** The terminal's size, or nothing when the terminal cannot say. */
async function readDimensions(tty: Pick<TtyPort, "getDimensions">): Promise<TerminalDimensions | undefined> {
  try {
    return await tty.getDimensions();
  } catch (error: unknown) {
    if (isExpectedSizeError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Interactive attach uses the native stream by default. A read-only viewer uses a bounded crop;
 * its watch and watchResize verbs never participate in the program's terminal sizing. A read-only viewer is opened
 * as a watch, which `openAttach` builds from the seat, the viewport and the mode checkpoint alone, so it never
 * carries the request to answer the program's terminal queries, whatever this says.
 */
function attachRequestOf(choice: StreamChoice, dimensions: TerminalDimensions | undefined): AttachRequest {
  if (choice.isRawTransport) {
    // The daemon's mode checkpoint reaches --safe too, whose allowlist passes the seat's mouse modes in it,
    // so modes the seat set before its replayed history still decide what the mouse does.
    return {
      seat: choice.seat,
      shouldRestoreInputModes: true,
      ...(!choice.isSafeRender && { shouldAnswerTerminalQueries: true }),
    };
  }
  return {
    seat: choice.seat,
    shouldRestoreInputModes: true,
    viewport: fitToTier(dimensions ?? { cols: 80, rows: 24 }, VIEWPORT_TIER),
  };
}

/** Fit before the raw snapshot is computed, not after it has overflowed a smaller terminal. */
async function sizeBeforeAttach(
  client: SeatdClient,
  window: InitialWindow,
): Promise<Result<TerminalDimensions | undefined, ClientFailure>> {
  if (!window.isRawTransport || window.isReadOnly === true || window.dimensions === undefined) {
    return ok(undefined);
  }
  const fitted = fitToTier(window.dimensions, CANONICAL_TIER);
  const sized = await client.resize({ seat: window.seat, ...fitted });
  if (!sized.ok) {
    // Spawning and stopping seats may accept attach before their PTY accepts a resize.
    // Let the session retry and report a refusal; only losing the connection prevents attach.
    if (sized.error.kind === "refused") {
      return ok(undefined);
    }
    return sized;
  }
  return ok(fitted);
}

/** Observation is a wire-level watch, never a mutating attach with only keyboard input disabled. */
function openAttach(
  client: SeatdClient,
  selection: { readonly request: AttachRequest; readonly isReadOnly: boolean },
): Promise<Result<AttachAck, ClientFailure>> {
  const { request } = selection;
  if (!selection.isReadOnly) {
    return client.attach(request);
  }
  let args: JsonObject = { seat: request.seat };
  if (request.viewport !== undefined) {
    args = { ...args, viewport: { cols: request.viewport.cols, rows: request.viewport.rows } };
  }
  if (request.shouldRestoreInputModes !== undefined) {
    args = { ...args, inputModes: request.shouldRestoreInputModes };
  }
  return client.call("watch", { args, read: readAttachAck });
}

/**
 * What the seat runs and who started it, asked before the stream opens, so the attach can say it of a seat whose
 * program draws nothing. A daemon that predates it, refuses it or has none for the seat leaves it undefined, and the
 * attach goes on without it.
 */
async function readLaunch(client: SeatdClient, seat: string): Promise<SeatLaunchSection | undefined> {
  const facts = await client.call("seatInfo", { args: { seat }, read: readSeatInfoResult });
  if (!facts.ok) {
    return undefined;
  }
  return facts.value.launch;
}

/** The seat and how it is attached: the same on every connection one attach makes. */
export interface StreamChoice {
  readonly seat: string;
  readonly isRawTransport: boolean;
  readonly isSafeRender: boolean;
  readonly isReadOnly?: boolean;
}

/** A connection with the seat's stream open on it, and the size the seat was given before it opened. */
export interface OpenedStream {
  readonly client: SeatdClient;
  readonly ack: AttachAck;
  readonly initialSize: TerminalDimensions | undefined;
  /** What the seat runs and who started it, when the daemon said. */
  readonly launch: SeatLaunchSection | undefined;
}

/** Where opening a stream stopped: connecting to the daemon, or attaching once connected. */
export interface StreamFailure {
  readonly step: "connect" | "attach";
  readonly failure: ClientFailure;
}

/**
 * Connects to the daemon and opens the seat's stream, sized to the terminal as it is now. An attach does
 * this once when it starts, and again each time it reconnects, so a reconnected attach is a fresh one.
 */
export async function openStream(input: {
  readonly socketPath: string;
  readonly token: string;
  readonly choice: StreamChoice;
  readonly tty: Pick<TtyPort, "getDimensions">;
  /**
   * Whether to ask `seatInfo` first. A minted attach token reaches only its stream's own verbs, so an attach made with
   * one does not ask.
   */
  readonly shouldReadLaunch?: boolean;
}): Promise<Result<OpenedStream, StreamFailure>> {
  const { choice } = input;
  const connected = await createSeatdClient({ socketPath: input.socketPath, token: input.token });
  if (!connected.ok) {
    return err({ step: "connect", failure: connected.error });
  }
  const client = connected.value;
  let launch: SeatLaunchSection | undefined;
  if (input.shouldReadLaunch === true) {
    launch = await readLaunch(client, choice.seat);
  }
  const dimensions = await readDimensions(input.tty);
  const sized = await sizeBeforeAttach(client, { ...choice, dimensions });
  if (!sized.ok) {
    client.close();
    return err({ step: "attach", failure: sized.error });
  }
  const opened = await openAttach(client, {
    request: attachRequestOf(choice, dimensions),
    isReadOnly: choice.isReadOnly === true,
  });
  if (!opened.ok) {
    client.close();
    return err({ step: "attach", failure: opened.error });
  }
  return ok({ client, ack: opened.value, initialSize: sized.value, launch });
}
