import { chmodSync } from "node:fs";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * How a hook `agy` runs reaches the session it belongs to: a socket in the session's private folder, one hook to a
 * connection. The hook writes what `agy` told it and waits for as long as the session takes to answer.
 */

const SOCKET_NAME = "hook.sock";
const PRIVATE = 0o600;
const NEWLINE = "\n";

interface Peer {
  received: string;
  unsent: Uint8Array;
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

interface HookSocket {
  close(): void;
}

/** `take` answers each hook once, now or later. A hook whose session is gone finds its socket closed. */
function listenForHooks(
  dir: string,
  take: (payload: JsonRecord, answer: (reply: JsonRecord) => void) => void,
): HookSocket {
  const path = `${dir}/${SOCKET_NAME}`;
  const decoder = new TextDecoder();
  const listener = Bun.listen<Peer>({
    unix: path,
    socket: {
      open(connection: Bun.Socket<Peer>): void {
        connection.data = { received: "", unsent: new Uint8Array() };
      },
      data(connection: Bun.Socket<Peer>, chunk: Uint8Array): void {
        connection.data.received += decoder.decode(chunk, { stream: true });
        if (!connection.data.received.endsWith(NEWLINE)) {
          return;
        }
        const payload = parseJsonRecordLine(connection.data.received);
        if (payload === undefined) {
          connection.terminate();
          return;
        }
        take(payload, (reply: JsonRecord): void => {
          connection.data.unsent = new TextEncoder().encode(`${JSON.stringify(reply)}${NEWLINE}`);
          sendRest(connection);
        });
      },
      drain(connection: Bun.Socket<Peer>): void {
        if (connection.data.unsent.byteLength > 0) {
          sendRest(connection);
        }
      },
    },
  });
  chmodSync(path, PRIVATE);
  return { close: (): void => listener.stop(true) };
}

/** What the session answers the hook `agy` ran with `payload`; rejects when no session answers. */
async function askSession(dir: string, payload: JsonRecord): Promise<JsonRecord> {
  const answered = Promise.withResolvers<JsonRecord>();
  const decoder = new TextDecoder();
  let received = "";
  const connection = await Bun.connect<Peer>({
    unix: `${dir}/${SOCKET_NAME}`,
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

export type { HookSocket };
export { askSession, listenForHooks };
