import { type EncodedFrame, encodeExited } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder, type HolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { TimerId } from "@seatd/host/clock.port";
import type { Logger } from "@seatd/host/logger.port";
import type { TerminalExit, TerminalObserver } from "#features/terminals/terminal.types.ts";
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

function sendLiveChunks(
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

export interface HolderConnection {
  readonly serial: number;
  readonly logger: Logger;
  readonly transport: Transport;
  readonly queue: OutboundQueue;
  readonly decoder: HolderFrameDecoder;
  phase: Phase;
  isChallenged?: boolean;
  helloTimer: TimerId | undefined;
  /** Not cleared by a queue drain: this controller cannot reconstruct bytes it never saw. */
  readonly incomplete: Set<number>;
  canReportGap: boolean;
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
    onGap(id: number): void;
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
      onTerminalFlood: (notice: TerminalFloodNotice): void => {
        options.onGap(notice.terminalId);
        logger.warn("a flooding terminal had unread output dropped", {
          connection: serial,
          terminalId: notice.terminalId,
          droppedBytes: notice.droppedBytes,
        });
      },
    }),
    decoder: createHolderFrameDecoder(),
    phase: "greeting",
    helloTimer: undefined,
    incomplete: new Set(),
    canReportGap: false,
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

export function liveObserver(
  connection: HolderConnection,
  options: {
    isActive(): boolean;
    control(frame: EncodedFrame): void;
    readonly maxPayloadBytes: number;
  },
): TerminalObserver {
  return {
    chunkRead: (id: number, chunk: Uint8Array): void => {
      if (options.isActive()) {
        sendLiveChunks(connection, { id, chunk, maxPayloadBytes: options.maxPayloadBytes });
      }
    },
    exited: (id: number, exit: TerminalExit): void => {
      if (!options.isActive()) {
        return;
      }
      const frame = encodeExited({ id, code: exit.code, signal: exit.signal });
      if (frame.ok && connection.queue.appendExit(id, frame.value)) {
        return;
      }
      // No healthy tail. A flood already signalled its gap; never move its backlog to the control queue.
      const droppedBytes = connection.queue.dropTerminal(id);
      if (droppedBytes > 0) {
        connection.logger.warn("a flooding terminal ended with unread output", {
          terminalId: id,
          droppedBytes,
        });
      }
      options.control(frame);
    },
  };
}
