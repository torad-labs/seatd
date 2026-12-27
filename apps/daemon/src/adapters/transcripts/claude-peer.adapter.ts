import { lstatSync, realpathSync } from "node:fs";
import { sayOnStderr } from "@seatd/host/stderr/say-on-stderr";
import { hasPasteEndMarker } from "@seatd/protocol/paste-end-marker.policy";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { incompletePeerWrite } from "./peer-write.policy.ts";

const encoder = new TextEncoder();
const MAX_TEXT_BYTES = 32_768;
const MAX_FRAME_BYTES = 65_536;
const OWNER_PERMISSIONS = 0o100;
const SEND_TIMEOUT_MS = 5000;
const MESSAGE_ID_KEY = "msg_id";
const SESSION_ID_KEY = "session_id";
const ENVELOPE_START = /<(?=\s*(?:\/\s*)?cross-session-message)/giu;

interface PeerSend {
  readonly socketPath: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
  readonly token: string | undefined;
  isCurrent(): boolean;
}

interface ClaudePeerSender {
  send(request: PeerSend): Promise<MessageChannelOutcome>;
}

/**
 * The socket's identity, once its real folder and the socket itself are proven this user's own and private. The folder
 * is followed to its real path and checked there, so a path through a system link (macOS's `/tmp` and `/var` are links
 * into `/private`) is checked where it leads; the socket itself is never a link. It is never `realpath` of the socket:
 * Bun's fails on a unix socket on macOS (EOPNOTSUPP, 31-container-check.md).
 */
function checkedSocket(path: string): string {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  if (!path.startsWith("/") || path.includes("\0") || name === "" || name === "." || name === "..") {
    throw new Error("native inbox path is not an absolute socket path");
  }
  const parent = realpathSync(path.slice(0, slash) || "/");
  const dir = lstatSync(parent);
  const socket = lstatSync(`${parent}/${name}`);
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    dir.uid !== uid ||
    socket.uid !== uid ||
    !dir.isDirectory() ||
    !socket.isSocket()
  ) {
    throw new Error("native inbox is not this user's socket");
  }
  if (dir.mode % OWNER_PERMISSIONS !== 0 || socket.mode % OWNER_PERMISSIONS !== 0) {
    throw new Error("native inbox or its folder is accessible to other users");
  }
  return `${socket.dev}:${socket.ino}`;
}

function peerTranscriptText(text: string): string {
  return text.replace(ENVELOPE_START, "<\\");
}

function peerMessageText(text: string): string {
  return `<cross-session-message from-name="seatd">\n${peerTranscriptText(text)}\n</cross-session-message>`;
}

function validatePeerMessageContent(text: string): string {
  if (hasPasteEndMarker(text)) {
    throw new Error("message contains the refused paste end marker");
  }
  const content = peerMessageText(text);
  if (encoder.encode(content).byteLength > MAX_TEXT_BYTES) {
    throw new Error("native message exceeds the peer text limit");
  }
  return content;
}

function frameOf(request: PeerSend): Uint8Array {
  const content = validatePeerMessageContent(request.text);
  let auth = "";
  if (request.token !== undefined) {
    auth = `${JSON.stringify({ type: "auth", token: request.token })}\n`;
  }
  const message = JSON.stringify({
    msgV: 1,
    [MESSAGE_ID_KEY]: request.messageId,
    type: "user",
    [SESSION_ID_KEY]: request.sessionId,
    priority: "next",
    message: {
      role: "user",
      content,
    },
  });
  const bytes = encoder.encode(`${auth}${message}\n`);
  if (bytes.byteLength > MAX_FRAME_BYTES) {
    throw new Error("native message exceeds the peer frame limit");
  }
  return bytes;
}

interface WriteOptions {
  readonly timeoutMs: number;
  readonly identity: string;
  readonly bytes: Uint8Array;
}

interface PendingSend {
  readonly request: PeerSend;
  readonly options: WriteOptions;
  isDone: boolean;
  offset: number;
  socket: Bun.Socket | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  resolve(outcome: MessageChannelOutcome): void;
}

function closeSocket(socket: Bun.Socket | undefined): void {
  if (socket === undefined) {
    return;
  }
  try {
    socket.end();
  } catch (error) {
    sayOnStderr(`seatd: claude peer socket end failed: ${errorDetail(error)}`);
  }
}

function finish(send: PendingSend, outcome: MessageChannelOutcome): void {
  if (send.isDone) {
    return;
  }
  send.isDone = true;
  clearTimeout(send.timer);
  closeSocket(send.socket);
  send.resolve(outcome);
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function flush(send: PendingSend, socket: Bun.Socket): void {
  if (send.isDone) {
    return;
  }
  try {
    const written = socket.write(send.options.bytes.subarray(send.offset));
    if (written < 0) {
      finish(send, incompletePeerWrite(send.offset, "native socket write failed with -1"));
      return;
    }
    if (written > 0) {
      send.offset += written;
    }
    if (send.offset === send.options.bytes.byteLength) {
      finish(send, { kind: "sent" });
    }
  } catch (error) {
    finish(send, { kind: "uncertain", reason: `native socket write failed: ${errorDetail(error)}` });
  }
}

function validationReason(error: unknown): string {
  if (error instanceof Error) {
    return `native inbox validation failed: ${error.message}`;
  }
  return "native inbox or message failed validation";
}

function validationRefusal(error: unknown): MessageChannelOutcome {
  const reason = validationReason(error);
  if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
    return { kind: "refused", reason, retryable: true };
  }
  return { kind: "refused", reason };
}

function opened(send: PendingSend, socket: Bun.Socket): void {
  send.socket = socket;
  if (send.isDone) {
    closeSocket(socket);
    return;
  }
  try {
    if (!send.request.isCurrent()) {
      finish(send, {
        kind: "refused",
        reason: "native session ownership could not be revalidated before writing",
        retryable: true,
      });
      return;
    }
    if (checkedSocket(send.request.socketPath) !== send.options.identity) {
      finish(send, {
        kind: "refused",
        reason: "native socket device/inode changed before writing",
        retryable: true,
      });
      return;
    }
    flush(send, socket);
  } catch (error) {
    finish(send, validationRefusal(error));
  }
}

/** This wire has no synchronous acknowledgment. A complete write is sent, never confirmed. */
function writeOnce(request: PeerSend, options: WriteOptions): Promise<MessageChannelOutcome> {
  return new Promise((resolve) => {
    const send: PendingSend = {
      request,
      options,
      isDone: false,
      offset: 0,
      socket: undefined,
      timer: undefined,
      resolve,
    };
    send.timer = setTimeout(
      () => finish(send, incompletePeerWrite(send.offset, "native socket send timed out")),
      options.timeoutMs,
    );
    void Bun.connect({
      unix: request.socketPath,
      socket: {
        open: (socket: Bun.Socket): void => opened(send, socket),
        data(): void {
          /* This wire returns no synchronous receipt; transcripts confirm reception. */
        },
        drain: (socket: Bun.Socket): void => flush(send, socket),
        error(): void {
          finish(send, incompletePeerWrite(send.offset, "native socket failed after connection"));
        },
        close(): void {
          finish(send, incompletePeerWrite(send.offset, "native socket closed before the full write"));
        },
      },
    }).catch((error: unknown) =>
      finish(send, incompletePeerWrite(send.offset, `native inbox is unreachable: ${errorDetail(error)}`)),
    );
  });
}

function createClaudePeerSender(options: { readonly timeoutMs?: number } = {}): ClaudePeerSender {
  return {
    send: (request: PeerSend): Promise<MessageChannelOutcome> => {
      try {
        if (!request.isCurrent()) {
          return Promise.resolve({
            kind: "refused",
            reason: "native session ownership could not be revalidated before connecting",
            retryable: true,
          });
        }
        const identity = checkedSocket(request.socketPath);
        const bytes = frameOf(request);
        return writeOnce(request, { identity, bytes, timeoutMs: options.timeoutMs ?? SEND_TIMEOUT_MS });
      } catch (error) {
        return Promise.resolve(validationRefusal(error));
      }
    },
  };
}

export type { ClaudePeerSender, PeerSend };
export { createClaudePeerSender, MAX_FRAME_BYTES, peerTranscriptText, validatePeerMessageContent };
