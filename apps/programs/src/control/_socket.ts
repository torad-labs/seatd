import { exchangeProgramFrame } from "@seatd/client/program-exchange";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { removeSocket, sealSocket } from "../adapters/host-files/_program-socket.ts";
import { programTransport } from "./program-mux.adapter.ts";
import type { Respond } from "./socket.adapter.ts";

const CLIENT_DEADLINE = 180_000;

/** The program channel on a socket of its own, which serves nothing else. */
function serve(path: string, respond: Respond): Disposable {
  removeSocket(path);
  const transport = programTransport(path.slice(0, path.lastIndexOf("/")));
  using resources = new DisposableStack();
  resources.use(transport.bind(respond));
  const server = Bun.listen({
    unix: path,
    socket: transport.wrap({ data: (socket: Bun.Socket): void => socket.terminate() }),
  });
  resources.defer(() => {
    server.stop(true);
    removeSocket(path);
  });
  sealSocket(path);
  return resources.move();
}

/** A request as it is written, with the whole reply: what a client's own reading of it would hide. */
function exchange(path: string, request: unknown): Promise<JsonValue> {
  return exchangeProgramFrame(path, request, { timeoutMs: CLIENT_DEADLINE });
}

export { exchange, serve };
