import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, wireObject } from "./acp-json.policy.ts";

const RECEIPT_FILE = "sender.sock";

async function peerFolder(): Promise<string> {
  return (await Bun.$`mktemp -d /tmp/acpp.XXXXXX`.quiet().text()).trim();
}

async function sendPeerLines(path: string, lines: readonly string[]): Promise<void> {
  const ready = Promise.withResolvers<void>();
  const bytes = new TextEncoder().encode(lines.join("\n"));
  let offset = 0;
  const flush = (socket: Bun.Socket): void => {
    const written = socket.write(bytes.subarray(offset));
    if (written < 0) {
      socket.terminate();
      ready.reject(new Error("peer socket write failed"));
      return;
    }
    offset += written;
    if (offset === bytes.length) {
      socket.end();
      ready.resolve();
    }
  };
  await Bun.connect({
    unix: path,
    socket: {
      open: flush,
      drain: flush,
      data(): void {
        /* Receipts arrive on a separate connection. */
      },
      close(): void {
        if (offset < bytes.length) {
          ready.reject(new Error("peer socket closed before send completed"));
        }
      },
      error(_socket: Bun.Socket, error: Error): void {
        ready.reject(error);
      },
    },
  });
  await ready.promise;
}

function peerMessage(root: string, id: string, content: string): string {
  return JSON.stringify(
    wireObject([
      ["msgV", 1],
      ["type", "user"],
      ["msg_id", id],
      ["from", `uds:${root}/cc-socks/${RECEIPT_FILE}`],
      ["message", { role: "user", content }],
    ]),
  );
}

async function receivePeerReceipt(root: string): Promise<{
  readonly receipt: Promise<JsonRecord>;
  readonly received: JsonRecord[];
  close(): void;
}> {
  const path = `${root}/cc-socks/${RECEIPT_FILE}`;
  const first = Promise.withResolvers<JsonRecord>();
  const received: JsonRecord[] = [];
  const listener = Bun.listen({
    unix: path,
    socket: {
      open(socket: Bun.Socket<string>): void {
        socket.data = "";
      },
      data(socket: Bun.Socket<string>, chunk: Uint8Array): void {
        socket.data += new TextDecoder().decode(chunk);
      },
      close(socket: Bun.Socket<string>): void {
        const line = socket.data.trim().split("\n").at(-1);
        if (line !== undefined && line.length > 0) {
          const parsed: unknown = JSON.parse(line);
          if (isJsonRecord(parsed)) {
            received.push(parsed);
            first.resolve(parsed);
          }
        }
      },
    },
  });
  await Bun.$`chmod 0600 ${path}`.quiet();
  // A receipt that never comes is a regression, not a reason to hang: the wait ends and says so, and the test's
  // own cleanup still runs. The wait ends with the scene, so a test that failed before it is never failed by it.
  const bound = Promise.withResolvers<never>();
  const timer = setTimeout((): void => {
    bound.reject(new Error(`no peer receipt within ${RECEIPT_BOUND_MS} ms`));
  }, RECEIPT_BOUND_MS);
  const receipt = Promise.race([first.promise, bound.promise]);
  const close = (): void => {
    clearTimeout(timer);
    listener.stop(true);
  };
  return { receipt, received, close };
}

function inboxKeyPath(root: string, pid: number, socketPath: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(socketPath).digest("hex");
  return `${root}/sessions/${pid}.${hash}.key`;
}

async function validPeerAuth(path: string): Promise<string> {
  const key: unknown = await Bun.file(path).json();
  if (!isJsonRecord(key) || typeof key.peerToken !== "string") {
    throw new Error("test peer token is missing");
  }
  return JSON.stringify({ type: "auth", token: key.peerToken });
}

/** How long a real process gets to show what a test waits for, well under the test's own timeout. */
const READY_BOUND_MS = 3000;
/** A receipt crosses a Unix socket in milliseconds; past this the sender was never answered. */
const RECEIPT_BOUND_MS = 10_000;

/**
 * Waits for `predicate`, and fails once `READY_BOUND_MS` passed, so a real-process test whose process never shows it
 * unwinds into its own cleanup (a runner's timeout would leave it suspended, its process running).
 */
async function readyWithin(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const until = Date.now() + READY_BOUND_MS;
  while (!(await predicate())) {
    if (Date.now() > until) {
      throw new Error(`never saw ${what}`);
    }
    await Bun.sleep(1);
  }
}

export {
  inboxKeyPath,
  peerFolder,
  peerMessage,
  readyWithin,
  receivePeerReceipt,
  sendPeerLines,
  validPeerAuth,
};
