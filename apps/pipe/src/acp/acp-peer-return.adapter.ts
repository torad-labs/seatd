import { findPeerKey, isPrivatePeerSocket } from "../adapters/host-files/peer-files.adapter.ts";
import { hostSignals } from "../composition/platform.ts";
import { describeError } from "./acp-error.policy.ts";
import type { PeerOutcome, PeerWireMessage } from "./acp-peer.types.ts";
import { encodePeerReceipt } from "./acp-peer-wire.policy.ts";

const RETURN_TIMEOUT_MS = 2000;
const RETURN_IDLE_SECONDS = 2;
const KEY_RETRY_MS = 25;
const MAX_INFLIGHT_RECEIPTS = 128;
const ADDRESS_PREFIX = "uds:";

/**
 * Receipts this process is writing now, at most `MAX_INFLIGHT_RECEIPTS` at once; the rest wait their turn in order. A
 * burst that waited together, as when `agy` opens, is answered in full: only a denied receipt is refused when full.
 */
let writing = 0;
const waitingToWrite: (() => void)[] = [];

function isReceiptQueueFull(): boolean {
  return writing >= MAX_INFLIGHT_RECEIPTS;
}

async function takeWriteSlot(): Promise<void> {
  if (!isReceiptQueueFull()) {
    writing += 1;
    return;
  }
  const slot = Promise.withResolvers<void>();
  waitingToWrite.push(slot.resolve);
  await slot.promise;
}

/** Hands this slot to the next receipt waiting, or frees it. */
function releaseWriteSlot(): void {
  const next = waitingToWrite.shift();
  if (next === undefined) {
    writing -= 1;
  } else {
    next();
  }
}

function logReceiptWarning(log: ((line: string) => void) | undefined, message: string): void {
  if (log === undefined) {
    process.stderr.write(`${message}\n`);
  } else {
    log(message);
  }
}

function findPeerKeyAcross(sessionsDirs: readonly string[], suffix: string): string | undefined {
  for (const dir of sessionsDirs) {
    const token = findPeerKey(dir, suffix, { processes: hostSignals() });
    if (token !== undefined) {
      return token;
    }
  }
  return undefined;
}

function peerSocketHash(path: string): string {
  return new Bun.CryptoHasher("sha256").update(path).digest("hex");
}

function receiptTarget(address: string, parent: string): string | undefined {
  const prefix = `${ADDRESS_PREFIX}${parent}/`;
  if (!address.startsWith(prefix)) {
    return undefined;
  }
  const name = address.slice(prefix.length);
  if (name.length === 0 || name.includes("/") || name.includes("\0")) {
    return undefined;
  }
  const path = address.slice(ADDRESS_PREFIX.length);
  if (isPrivatePeerSocket(path, parent)) {
    return path;
  }
  return undefined;
}

function writeReceipt(
  path: string,
  options: {
    readonly parent: string;
    readonly wire: string;
    readonly log?: ((line: string) => void) | undefined;
  },
): Promise<boolean> {
  const completed = Promise.withResolvers<boolean>();
  const bytes = new TextEncoder().encode(options.wire);
  let offset = 0;
  let connection: Bun.Socket | undefined;
  let finished = false;
  const timer = setTimeout(() => finish(false), RETURN_TIMEOUT_MS);
  function finish(isSent: boolean): void {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    if (isSent) {
      connection?.end();
    } else {
      connection?.terminate();
    }
    completed.resolve(isSent);
  }
  function flush(socket: Bun.Socket): void {
    if (finished) {
      return;
    }
    const written = socket.write(bytes.subarray(offset));
    if (written < 0) {
      finish(false);
      return;
    }
    offset += written;
    if (offset === bytes.length) {
      finish(true);
    }
  }
  void Bun.connect({
    unix: path,
    socket: {
      open(socket: Bun.Socket): void {
        connection = socket;
        socket.timeout(RETURN_IDLE_SECONDS);
        if (finished || !isPrivatePeerSocket(path, options.parent)) {
          socket.terminate();
          finish(false);
          return;
        }
        flush(socket);
      },
      drain: flush,
      data(): void {
        /* The receipt is one-way. */
      },
      error: (): void => finish(false),
      close: (): void => finish(false),
    },
  }).catch((error: unknown) => {
    logReceiptWarning(
      options.log,
      `seatd-pipe: peer receipt connect to ${path} failed: ${describeError(error)}`,
    );
    finish(false);
  });
  return completed.promise;
}

async function returnPeerReceipt(
  message: PeerWireMessage,
  options: {
    readonly outcome: PeerOutcome;
    readonly socketPath: string;
    readonly parent: string;
    readonly sessionsDirs: readonly string[];
    readonly log?: ((line: string) => void) | undefined;
  },
): Promise<boolean> {
  if (message.id === undefined || message.address === undefined) {
    return true;
  }
  const path = receiptTarget(message.address, options.parent);
  if (path === undefined) {
    return false;
  }
  let auth = "";
  if (options.outcome.status !== "denied") {
    const suffix = `.${peerSocketHash(path)}.key`;
    let token = findPeerKeyAcross(options.sessionsDirs, suffix);
    if (token === undefined) {
      await Bun.sleep(KEY_RETRY_MS);
      token = findPeerKeyAcross(options.sessionsDirs, suffix);
    }
    if (token === undefined) {
      logReceiptWarning(
        options.log,
        `seatd-pipe: peer key not found for ${path}; sending unauthenticated receipt`,
      );
    } else {
      auth = `${JSON.stringify({ type: "auth", token })}\n`;
    }
  }
  const wire = encodePeerReceipt({
    id: crypto.randomUUID(),
    originalId: message.id,
    address: `${ADDRESS_PREFIX}${options.socketPath}`,
    outcome: options.outcome,
  });
  return await writeReceipt(path, { parent: options.parent, wire: auth + wire, log: options.log });
}

/** Sends a receipt once a write slot is free; says so in the log when the sender could not be reached. */
async function sendBoundedPeerReceipt(context: {
  readonly message: PeerWireMessage;
  readonly outcome: PeerOutcome;
  readonly socketPath: string;
  readonly parent: string;
  readonly sessionsDirs: readonly string[];
  log(line: string): void;
}): Promise<void> {
  await takeWriteSlot();
  try {
    const sent = await returnPeerReceipt(context.message, {
      outcome: context.outcome,
      socketPath: context.socketPath,
      parent: context.parent,
      sessionsDirs: context.sessionsDirs,
      log: context.log,
    });
    if (!sent) {
      context.log("seatd-pipe: peer receipt could not be sent");
    }
  } finally {
    releaseWriteSlot();
  }
}

export { isReceiptQueueFull, peerSocketHash, returnPeerReceipt, sendBoundedPeerReceipt };
