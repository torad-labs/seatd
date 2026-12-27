import { exchangeProgramFrame } from "@seatd/client/program-exchange";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { removeSocket, sealSocket } from "../adapters/host-files/program-files.adapter.ts";
import { handlers, type Respond } from "./socket.adapter.ts";

const CLIENT_DEADLINE = 180_000;
function serve(path: string, respond: Respond): Disposable {
  removeSocket(path);
  const sockets = new Map();
  const root = path.slice(0, path.lastIndexOf("/"));
  const server = Bun.listen({ unix: path, socket: handlers(sockets, respond, root) });
  try {
    sealSocket(path);
  } catch (error) {
    server.stop(true);
    throw error;
  }
  return {
    [Symbol.dispose](): void {
      server.stop(true);
      removeSocket(path);
    },
  };
}

// Raw-envelope compatibility for protocol fixtures, including standalone servers.
function exchange(path: string, request: unknown): Promise<JsonValue> {
  return exchangeProgramFrame(path, request, { timeoutMs: CLIENT_DEADLINE });
}
function exchangeDedicated(path: string, request: unknown): Promise<JsonValue> {
  return exchangeProgramFrame(path, request, { timeoutMs: CLIENT_DEADLINE }, "dedicated");
}

export { exchange, exchangeDedicated, serve };
