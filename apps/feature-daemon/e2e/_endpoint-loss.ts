import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import { expect } from "@seatd/host/_seated-tests";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import { unwrap } from "./_harness.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";
import { createRawPayloads, framePayload } from "./_raw-frames.ts";

// A one-call Unix relay. Pass authentication in both directions, then hold the daemon's
// complete answer off the client socket until the program's own receipt is visible.
async function loseResponse(
  daemon: PlainDaemon,
  request: Extract<ManagedRequest, { op: "action" }>,
  application: () => Promise<void>,
): Promise<void> {
  const replies = createRawPayloads();
  const upstream = await Bun.connect({
    unix: daemon.socketPath,
    socket: {
      data(_socket: Bun.Socket, bytes: Uint8Array): void {
        replies.accept(bytes);
      },
    },
  });
  const socketPath = `${daemon.place.dir}/relay.sock`;
  const connected = Promise.withResolvers<Bun.Socket>();
  const relay = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket: Bun.Socket): void {
        connected.resolve(socket);
      },
      data(_socket: Bun.Socket, bytes: Uint8Array): void {
        upstream.write(bytes);
      },
    },
  });
  try {
    const opening = createSeatdClient({ socketPath, token: daemon.token });
    const downstream = await connected.promise;
    downstream.write(framePayload(await replies.next()));
    const client = unwrap(await opening);
    try {
      const pending = managed(client, request);
      const reply: unknown = JSON.parse(await replies.next());
      expect(reply).toMatchObject({ ok: true });
      await application();
      downstream.terminate();
      expect(await pending).toMatchObject({ ok: false, error: { kind: "transport" } });
    } finally {
      client.close();
    }
  } finally {
    relay.stop(true);
    upstream.terminate();
  }
}

export { loseResponse };
