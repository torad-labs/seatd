import type { EncodedFrame } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder, type HolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { dataFrames } from "./hand-over.policy.ts";
import {
  createOutboundQueue,
  type OutboundQueue,
  type TerminalFloodNotice,
} from "./outbound-queue.service.ts";
import type { Transport } from "./socket-listener.port.ts";

/* Per-connection outbound encoding and queue helpers shared by holder-server.service.ts. */

type Phase = "greeting" | "controlling" | "closing";

function _bytesOf(logger: Logger, frame: EncodedFrame): Uint8Array | undefined {
  if (frame.ok) {
    return frame.value;
  }
  logger.error("a frame was too large to send", { byteLength: frame.error.byteLength });
  return undefined;
}

export interface HolderConnection {
  readonly serial: number;
  readonly logger: Logger;
  readonly transport: Transport;
  readonly queue: OutboundQueue;
  readonly decoder: HolderFrameDecoder;
  phase: Phase;
  helloTimer: TimerId | undefined;
  canObserveWait: boolean;
  canStopExact: boolean;
}

export function createHolderConnection(
  transport: Transport,
  options: {
    readonly serial: number;
    readonly maxTerminalUnsentBytes: number;
    readonly roundRobinQuantumBytes: number;
    readonly logger: Logger;
  },
): HolderConnection {
  const { serial, logger } = options;
  return {
    serial,
    logger,
    transport,
    queue: createOutboundQueue(transport, {
      maxTerminalUnsentBytes: options.maxTerminalUnsentBytes,
      roundRobinQuantumBytes: options.roundRobinQuantumBytes,
      onWriteError: (error: unknown): void => logger.warn("write", { serial, error }),
      onTerminalFlood: (notice: TerminalFloodNotice): void =>
        logger.warn("a flooding terminal had unread output dropped", {
          connection: serial,
          terminalId: notice.terminalId,
          droppedBytes: notice.droppedBytes,
        }),
    }),
    decoder: createHolderFrameDecoder(),
    phase: "greeting",
    helloTimer: undefined,
    canObserveWait: false,
    canStopExact: false,
  };
}

export function sendEncodedFrame(connection: HolderConnection, frame: EncodedFrame): void {
  const bytes = _bytesOf(connection.logger, frame);
  if (bytes !== undefined) {
    connection.queue.send(bytes);
  }
}

export function* encodeFrames(
  connection: HolderConnection,
  frames: Iterable<EncodedFrame>,
): Generator<Uint8Array, undefined> {
  for (const frame of frames) {
    const bytes = _bytesOf(connection.logger, frame);
    if (bytes !== undefined) {
      yield bytes;
    }
  }
  return undefined;
}

export function sendLiveChunks(
  connection: HolderConnection,
  options: { readonly id: number; readonly chunk: Uint8Array; readonly maxPayloadBytes: number },
): void {
  for (const frame of dataFrames(options.id, options.chunk, { maxPayloadBytes: options.maxPayloadBytes })) {
    const bytes = _bytesOf(connection.logger, frame);
    if (bytes !== undefined) {
      connection.queue.sendLive(options.id, bytes);
    }
  }
}
