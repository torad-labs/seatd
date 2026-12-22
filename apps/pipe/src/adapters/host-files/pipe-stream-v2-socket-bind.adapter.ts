import { chmodSync, linkSync, lstatSync, unlinkSync } from "node:fs";
import { SEATED_PLATFORMS, socketPathBytesOf } from "@seatd/host/host-platform";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeJournalSubscription } from "../../stream-v2/pipe-journal.port.ts";
import { verifyExistingPrivateJournalDir } from "./pipe-journal-dir.adapter.ts";

const STREAM_V2_SOCKET_NAME = "stream-v2.sock";
const SOCKET_PATH_BYTES = Math.min(...SEATED_PLATFORMS.map(socketPathBytesOf));
const PRIVATE_SOCKET_MODE = 0o600;
const MAX_REQUEST_BYTES = 4096;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

type SocketRequest =
  | { readonly mode: "range"; readonly fromSeq: number; readonly toSeq: number }
  | { readonly mode: "after"; readonly cursorSeq: number }
  | { readonly mode: "snapshot"; readonly seq?: number }
  | { readonly mode: "ack"; readonly consumer: string; readonly seq: number };

interface SocketClientState {
  readonly requestBuffer: Uint8Array;
  requestLength: number;
  isSubscribed: boolean;
  isReplaying: boolean;
  replayMode: "none" | "range" | "live";
  nextReplaySeq: number;
  replay: Iterator<PipeStreamV2Frame> | undefined;
  stopSeq: number;
  isClosing: boolean;
  readonly chunks: Uint8Array[];
  pendingBytes: number;
  subscription: PipeJournalSubscription | undefined;
}

function newSocketClientState(): SocketClientState {
  return {
    requestBuffer: new Uint8Array(MAX_REQUEST_BYTES),
    requestLength: 0,
    isSubscribed: false,
    isReplaying: false,
    replayMode: "none",
    nextReplaySeq: 0,
    replay: undefined,
    stopSeq: 0,
    isClosing: false,
    chunks: [],
    pendingBytes: 0,
    subscription: undefined,
  };
}

function writeQueuedSocketBytes(socket: Bun.Socket, client: SocketClientState): boolean {
  while (client.pendingBytes > 0) {
    const [head] = client.chunks;
    if (head === undefined) {
      return false;
    }
    const written = socket.write(head);
    if (written < 0) {
      return false;
    }
    client.pendingBytes -= written;
    if (written < head.byteLength) {
      client.chunks[0] = head.subarray(written);
      break;
    }
    client.chunks.shift();
  }
  return true;
}

function ownedSocketIdentity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || Number(stat.uid) !== process.getuid?.() || !stat.isSocket()) {
    return undefined;
  }
  return `${stat.dev}:${stat.ino}`;
}

function isWhole(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSocketRequest(line: Uint8Array): SocketRequest | undefined {
  try {
    const parsed: JsonValue = JSON.parse(decoder.decode(line));
    if (!isJsonObjectValue(parsed)) {
      return undefined;
    }
    if (parsed.mode === "range" && isWhole(parsed.fromSeq) && isWhole(parsed.toSeq)) {
      return { mode: "range", fromSeq: parsed.fromSeq, toSeq: parsed.toSeq };
    }
    if (parsed.mode === "after" && isWhole(parsed.cursorSeq)) {
      return { mode: "after", cursorSeq: parsed.cursorSeq };
    }
    if (parsed.mode === "snapshot" && (parsed.seq === undefined || isWhole(parsed.seq))) {
      return { mode: "snapshot", ...(parsed.seq !== undefined && { seq: parsed.seq }) };
    }
    if (
      parsed.mode === "ack" &&
      typeof parsed.consumer === "string" &&
      parsed.consumer.length > 0 &&
      isWhole(parsed.seq)
    ) {
      return { mode: "ack", consumer: parsed.consumer, seq: parsed.seq };
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
      throw error;
    }
  }
  return undefined;
}

/** Verifies `DIR/stream-v2.sock` sits inside a private owned directory and is a user-owned socket. */
function trustedPipeStreamV2Socket(directory: string): string {
  verifyExistingPrivateJournalDir(directory);
  const path = `${directory}/${STREAM_V2_SOCKET_NAME}`;
  if (ownedSocketIdentity(path) === undefined) {
    throw new Error("the stream-v2 socket is not present or does not belong to this user");
  }
  return path;
}

function bindStreamV2Socket(
  directory: string,
  handler: Bun.SocketHandler<undefined>,
): { readonly socketPath: string; stop(): void } {
  verifyExistingPrivateJournalDir(directory);
  const socketPath = `${directory}/${STREAM_V2_SOCKET_NAME}`;
  if (encoder.encode(socketPath).byteLength > SOCKET_PATH_BYTES) {
    throw new Error(`stream-v2 socket path exceeds ${SOCKET_PATH_BYTES} bytes`);
  }
  const staging = `${directory}/.${crypto.randomUUID().slice(0, STREAM_V2_SOCKET_NAME.length - 1)}`;
  let listener: Bun.UnixSocketListener<undefined> | undefined;
  let boundId: string | undefined;

  function stop(): void {
    try {
      listener?.stop();
      if (boundId !== undefined && ownedSocketIdentity(socketPath) === boundId) {
        unlinkSync(socketPath);
      }
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        process.stderr.write("seatd-pipe: could not clean up the stream-v2 socket\n");
      }
    }
  }

  try {
    listener = Bun.listen({ unix: staging, socket: handler });
    boundId = ownedSocketIdentity(staging);
    if (boundId === undefined) {
      throw new Error("stream-v2 did not bind an owned socket");
    }
    chmodSync(staging, PRIVATE_SOCKET_MODE);
    linkSync(staging, socketPath);
    unlinkSync(staging);
  } catch (error: unknown) {
    stop();
    throw error;
  }
  return { socketPath, stop };
}

export type { SocketClientState, SocketRequest };
export {
  bindStreamV2Socket,
  MAX_REQUEST_BYTES,
  newSocketClientState,
  parseSocketRequest,
  STREAM_V2_SOCKET_NAME,
  trustedPipeStreamV2Socket,
  writeQueuedSocketBytes,
};
