import { chmodSync, rmSync } from "node:fs";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * How a hook `agy` runs reaches the session it belongs to: a socket in the session's private folder, one hook to a
 * connection. The hook writes what `agy` told it and waits for as long as the session takes to answer.
 */

const SOCKET_NAME = "hook.sock";
/** What a socket's path may hold on macOS, which allows less than Linux. */
const LONGEST_PATH = 103;
const NAME_RADIX = 36;
const PRIVATE = 0o600;
const NEWLINE = "\n";

interface Peer {
  received: string;
  unsent: Uint8Array;
}

/** One hook that waits: `gone` settles once it waits no more. */
interface HookPeer extends Peer {
  /** Its own, since a chunk may end inside a character while another hook writes. */
  readonly decoder: TextDecoder;
  readonly gone: PromiseWithResolvers<void>;
}

interface WaitingHook {
  readonly payload: JsonRecord;
  readonly gone: Promise<void>;
  answer(reply: JsonRecord): void;
}

/** Writes on as the socket takes it, and ends it once all of it went. */
function sendRest(connection: Bun.Socket<Peer>): void {
  const { data: exchange } = connection;
  const sent = connection.write(exchange.unsent);
  if (sent < 0) {
    connection.terminate();
    return;
  }
  exchange.unsent = exchange.unsent.subarray(sent);
  if (exchange.unsent.byteLength === 0) {
    connection.end();
  }
}

/**
 * Beside the folder under a shorter name when a path inside it would be too long. Only a user's own runtime folder is
 * that deep, macOS's: nobody else can enter it.
 */
function socketPathOf(dir: string): string {
  const inside = `${dir}/${SOCKET_NAME}`;
  if (new TextEncoder().encode(inside).byteLength <= LONGEST_PATH) {
    return inside;
  }
  return `${dir.slice(0, dir.lastIndexOf("/"))}/${Bun.hash(dir).toString(NAME_RADIX)}.sock`;
}

interface HookSocket {
  close(): void;
}

/** `take` answers each hook once, now or later. A hook whose session is gone finds its socket closed. */
function listenForHooks(dir: string, take: (hook: WaitingHook) => void): HookSocket {
  const path = socketPathOf(dir);
  const listener = Bun.listen<HookPeer>({
    unix: path,
    socket: {
      open(connection: Bun.Socket<HookPeer>): void {
        connection.data = {
          decoder: new TextDecoder(),
          received: "",
          unsent: new Uint8Array(),
          gone: Promise.withResolvers<void>(),
        };
      },
      data(connection: Bun.Socket<HookPeer>, chunk: Uint8Array): void {
        connection.data.received += connection.data.decoder.decode(chunk, { stream: true });
        if (!connection.data.received.endsWith(NEWLINE)) {
          return;
        }
        const payload = parseJsonRecordLine(connection.data.received);
        if (payload === undefined) {
          connection.terminate();
          return;
        }
        const answer = (reply: JsonRecord): void => {
          connection.data.unsent = new TextEncoder().encode(`${JSON.stringify(reply)}${NEWLINE}`);
          sendRest(connection);
        };
        take({ payload, answer, gone: connection.data.gone.promise });
      },
      drain(connection: Bun.Socket<HookPeer>): void {
        if (connection.data.unsent.byteLength > 0) {
          sendRest(connection);
        }
      },
      close(connection: Bun.Socket<HookPeer>): void {
        connection.data.gone.resolve();
      },
    },
  });
  chmodSync(path, PRIVATE);
  return {
    close: (): void => {
      listener.stop(true);
      rmSync(path, { force: true });
    },
  };
}

/** What the session answers the hook `agy` ran with `payload`; rejects when no session answers. */
async function askSession(dir: string, payload: JsonRecord): Promise<JsonRecord> {
  const answered = Promise.withResolvers<JsonRecord>();
  const decoder = new TextDecoder();
  let received = "";
  const connection = await Bun.connect<Peer>({
    unix: socketPathOf(dir),
    data: { received: "", unsent: new TextEncoder().encode(`${JSON.stringify(payload)}${NEWLINE}`) },
    socket: {
      data(_connection: Bun.Socket<Peer>, chunk: Uint8Array): void {
        received += decoder.decode(chunk, { stream: true });
      },
      drain(open: Bun.Socket<Peer>): void {
        sendQuestion(open);
      },
      close(): void {
        const reply = parseJsonRecordLine(received);
        if (reply === undefined) {
          answered.reject(new Error("the session ended before it answered"));
        } else {
          answered.resolve(reply);
        }
      },
    },
  });
  sendQuestion(connection);
  return await answered.promise;
}

function sendQuestion(connection: Bun.Socket<Peer>): void {
  const { data: exchange } = connection;
  if (exchange.unsent.byteLength === 0) {
    return;
  }
  const sent = connection.write(exchange.unsent);
  if (sent < 0) {
    connection.terminate();
    return;
  }
  exchange.unsent = exchange.unsent.subarray(sent);
}

export type { HookSocket, WaitingHook };
export { askSession, listenForHooks };
