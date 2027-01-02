import { own } from "./_acp-owned-processes.ts";
import { awaiting, type Ending } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, wireObject } from "./acp-json.policy.ts";

const RECEIPT_FILE = "sender.sock";

async function peerFolder(): Promise<string> {
  return (await Bun.$`mktemp -d /tmp/acpp.XXXXXX`.quiet().text()).trim();
}

/** A folder as `peerFolder` makes one, removed when the test file that asked for it ends (`endOwned`). */
async function ownPeerFolder(): Promise<string> {
  const root = await peerFolder();
  own(() => {
    Bun.spawnSync(["rm", "-rf", root]);
  });
  return root;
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

/** `ending`: the bridge that is to send the receipt, which fails the wait at once when it dies first. */
async function receivePeerReceipt(
  root: string,
  options?: { readonly ending?: Ending },
): Promise<{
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
  return {
    // Waited for as the receipt itself: a bridge that dies first fails it at once, and a sender never answered says so on stderr.
    get receipt(): Promise<JsonRecord> {
      return awaiting(first.promise, "the peer's receipt", {
        ...(options?.ending !== undefined && { ending: options.ending }),
      });
    },
    received,
    close: (): void => listener.stop(true),
  };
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

export {
  inboxKeyPath,
  ownPeerFolder,
  peerFolder,
  peerMessage,
  receivePeerReceipt,
  sendPeerLines,
  validPeerAuth,
};
