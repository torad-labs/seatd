import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import { isWhole } from "@seatd/protocol/pipe-stream-fields";
import type { PipeJournalSubscription } from "../../stream/pipe-journal.port.ts";
import { verifyExistingPrivateJournalDir } from "./pipe-journal-dir.adapter.ts";
import { bindPrivateSocket, checkSocketPath, ownedIdentity } from "./private-socket.adapter.ts";

const STREAM_V2_SOCKET_NAME = "stream-v2.sock";
const MAX_REQUEST_BYTES = 4096;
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
  if (ownedIdentity(path, "socket") === undefined) {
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
  checkSocketPath(socketPath);
  const bound = bindPrivateSocket({ directory, name: STREAM_V2_SOCKET_NAME }, handler);
  function stop(): void {
    try {
      bound.stop();
      bound.unlink();
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        process.stderr.write("seatd-pipe: could not clean up the stream-v2 socket\n");
      }
    }
  }
  return { socketPath, stop };
}

export type { SocketClientState, SocketRequest };
export {
  bindStreamV2Socket,
  MAX_REQUEST_BYTES,
  newSocketClientState,
  parseSocketRequest,
  trustedPipeStreamV2Socket,
};
