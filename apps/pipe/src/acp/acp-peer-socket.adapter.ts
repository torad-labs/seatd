import {
  peerOwnerUid,
  preparePeerFolder,
  sealPeerSocket,
  unlinkPeerFile,
  writePeerKey,
} from "../adapters/host-files/peer-files.adapter.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import type { PeerInbox, PeerOutcome, PeerWireMessage } from "./acp-peer.types.ts";
import { MAX_INFLIGHT_RECEIPTS, peerSocketHash, sendBoundedPeerReceipt } from "./acp-peer-return.adapter.ts";
import { reapExistingPeerSocket } from "./acp-peer-stale.adapter.ts";
import {
  decodePeerFrame,
  PEER_MAX_LINE_BYTES,
  PEER_MAX_TEXT_BYTES,
  peerAuthLine,
} from "./acp-peer-wire.policy.ts";

const SOCKET_PATH_BYTES = 103;
const IDLE_MS = 10_000;
const INITIAL_LINE_BYTES = 256;
const TOKEN_BYTES = 16;
const HEX_RADIX = 16;
const NEWLINE = 0x0a;
const TRAILING_SLASHES = /\/+$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PeerSocketOptions {
  readonly runtimeDir: string | undefined;
  readonly sessionsDir: string;
  readonly defaultSessionsDir?: string | undefined;
  readonly pid: number;
  onMessage(message: PeerWireMessage): Promise<PeerOutcome>;
  log(line: string): void;
}

interface PeerConnection {
  bytes: Uint8Array;
  length: number;
  auth: "verified" | "denied" | undefined;
  isEnded: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
}

function randomPeerToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  return Array.from(bytes, (byte) => byte.toString(HEX_RADIX).padStart(2, "0")).join("");
}

function socketFolder(runtimeDir: string | undefined, name: string): string {
  if (runtimeDir?.startsWith("/") === true) {
    const folder = `${runtimeDir.replace(TRAILING_SLASHES, "")}/cc-socks`;
    if (encoder.encode(`${folder}/${name}`).length <= SOCKET_PATH_BYTES) {
      return folder;
    }
  }
  return `/tmp/cc-socks-${peerOwnerUid()}`;
}

/** Processes one line; returns false once a denied connection has emitted at most one refusal receipt and must end. */
function consumeLine(
  state: PeerConnection,
  options: {
    readonly expected: Uint8Array;
    onMessage(message: PeerWireMessage, isVerified: boolean): void;
  },
): boolean {
  const line = decoder.decode(state.bytes.subarray(0, state.length));
  state.length = 0;
  if (state.auth === undefined) {
    const auth = peerAuthLine(line);
    switch (auth.kind) {
      case "token": {
        const offered = encoder.encode(auth.token);
        state.auth = "denied";
        if (offered.length === options.expected.length && crypto.timingSafeEqual(offered, options.expected)) {
          state.auth = "verified";
        }
        // Allow one following message line so a wrong-token peer still receives its single denied receipt.
        return true;
      }
      case "malformed":
        state.auth = "denied";
        return true;
      default:
        state.auth = "denied";
    }
  }
  // A rejected message can name its receipt destination, but it never reaches the session queue.
  const frame = decodePeerFrame(line);
  if (frame?.kind === "message") {
    options.onMessage(frame, state.auth === "verified");
  }
  return state.auth === "verified";
}

function armIdle(socket: Bun.Socket<PeerConnection>): void {
  clearTimeout(socket.data.idle);
  socket.data.idle = setTimeout(() => socket.terminate(), IDLE_MS);
}

/** Grow the line buffer only as bytes arrive, not when an idle connection opens. */
function appendPeerByte(state: PeerConnection, byte: number): boolean {
  if (state.length === state.bytes.length) {
    if (state.length === PEER_MAX_LINE_BYTES) {
      return false;
    }
    const bytes = new Uint8Array(
      Math.min(PEER_MAX_LINE_BYTES, Math.max(INITIAL_LINE_BYTES, state.length * 2)),
    );
    bytes.set(state.bytes);
    state.bytes = bytes;
  }
  state.bytes[state.length] = byte;
  state.length += 1;
  return true;
}

function bindPeerSocket(
  path: string,
  options: Parameters<typeof consumeLine>[1],
): Bun.SocketListener<PeerConnection> {
  return Bun.listen<PeerConnection>({
    unix: path,
    socket: {
      open(socket: Bun.Socket<PeerConnection>): void {
        socket.data = {
          bytes: new Uint8Array(0),
          length: 0,
          auth: undefined,
          isEnded: false,
          idle: undefined,
        };
        armIdle(socket);
      },
      data(socket: Bun.Socket<PeerConnection>, chunk: Uint8Array): void {
        const state = socket.data;
        if (state === undefined || state.isEnded) {
          return;
        }
        armIdle(socket);
        for (const byte of chunk) {
          if (byte === NEWLINE) {
            if (!consumeLine(state, options)) {
              state.isEnded = true;
              socket.end();
              return;
            }
          } else if (!appendPeerByte(state, byte)) {
            state.isEnded = true;
            socket.terminate();
            return;
          }
        }
      },
      end(socket: Bun.Socket<PeerConnection>): void {
        const state = socket.data;
        if (state !== undefined && !state.isEnded && state.length > 0) {
          consumeLine(state, options);
        }
        socket.end();
      },
      close(socket: Bun.Socket<PeerConnection>): void {
        clearTimeout(socket.data?.idle);
      },
      error(socket: Bun.Socket<PeerConnection>): void {
        socket.terminate();
      },
    },
  });
}

async function peerOutcome(
  message: PeerWireMessage,
  options: {
    readonly isVerified: boolean;
    readonly isClosing: boolean;
    readonly onMessage: PeerSocketOptions["onMessage"];
    readonly log: PeerSocketOptions["log"];
  },
): Promise<PeerOutcome> {
  if (!options.isVerified) {
    return { status: "denied", detail: "bad peer token" };
  }
  if (encoder.encode(message.text).length > PEER_MAX_TEXT_BYTES) {
    return { status: "refused", detail: "too large" };
  }
  if (options.isClosing) {
    return { status: "dropped", detail: "session closed" };
  }
  try {
    return await options.onMessage(message);
  } catch (error: unknown) {
    options.log(`seatd-pipe: peer message delivery failed: ${describeError(error)}`);
    return { status: "dropped", detail: "delivery failed" };
  }
}

function removePeerFile(path: string, log: PeerSocketOptions["log"]): void {
  try {
    unlinkPeerFile(path);
  } catch (error: unknown) {
    log(`seatd-pipe: could not remove peer inbox file: ${describeError(error)}`);
  }
}

function servePeerSocket(
  socketPath: string,
  keyPath: string,
  options: PeerSocketOptions & { readonly token: string; readonly parent: string },
): PeerInbox {
  const receipts = new Set<Promise<void>>();
  const sessionsDirs = [...new Set([options.sessionsDir, options.defaultSessionsDir ?? options.sessionsDir])];
  let isClosing = false;
  let isWithdrawn = false;
  let cleanup: Promise<void> | undefined;
  const listener = bindPeerSocket(socketPath, {
    expected: encoder.encode(options.token),
    onMessage: (message: PeerWireMessage, isVerified: boolean): void => {
      if (!isVerified && receipts.size >= MAX_INFLIGHT_RECEIPTS) {
        options.log("seatd-pipe: peer receipt queue full; dropping denied receipt");
        return;
      }
      const { parent, log } = options;
      const task = peerOutcome(message, { isVerified, isClosing, onMessage: options.onMessage, log })
        .then((outcome) =>
          sendBoundedPeerReceipt(receipts.size, { message, outcome, socketPath, parent, sessionsDirs, log }),
        )
        .catch((error: unknown) => {
          log(`seatd-pipe: peer receipt failed: ${describeError(error)}`);
        });
      receipts.add(task);
      void task.finally((): boolean => receipts.delete(task));
    },
  });
  try {
    sealPeerSocket(socketPath);
    writePeerKey(keyPath, options.token);
  } catch (error) {
    listener.stop(true);
    removePeerFile(socketPath, options.log);
    throw error;
  }
  /** Stops listening and removes the key and the socket, once. */
  const withdraw = (): void => {
    if (isWithdrawn) {
      return;
    }
    isWithdrawn = true;
    listener.stop(true);
    removePeerFile(keyPath, options.log);
    removePeerFile(socketPath, options.log);
  };
  return {
    socketPath,
    beginShutdown: (): void => {
      isClosing = true;
    },
    close: (): Promise<void> => {
      isClosing = true;
      cleanup ??= Promise.resolve().then(async () => {
        withdraw();
        await Promise.allSettled(receipts);
      });
      return cleanup;
    },
    closeSync: (): void => {
      isClosing = true;
      withdraw();
    },
  };
}

async function openAcpPeerSocket(options: PeerSocketOptions): Promise<PeerInbox | undefined> {
  try {
    const name = `${options.pid}.sock`;
    const parent = socketFolder(options.runtimeDir, name);
    const socketPath = `${parent}/${name}`;
    const keyPath = `${options.sessionsDir}/${options.pid}.${peerSocketHash(socketPath)}.key`;
    preparePeerFolder(parent, { isRegistry: false });
    preparePeerFolder(options.sessionsDir, { isRegistry: true });
    await reapExistingPeerSocket(socketPath, keyPath);
    const serveOptions = { ...options, parent, token: randomPeerToken() };
    try {
      return servePeerSocket(socketPath, keyPath, serveOptions);
    } catch (error: unknown) {
      if (errorCode(error) !== "EADDRINUSE") {
        throw error;
      }
      await reapExistingPeerSocket(socketPath, keyPath);
      return servePeerSocket(socketPath, keyPath, serveOptions);
    }
  } catch (error: unknown) {
    options.log(`seatd-pipe: peer inbox could not be opened: ${describeError(error)}`);
    return undefined;
  }
}

export { openAcpPeerSocket };
