import { afterEach, beforeEach, expect, test } from "bun:test";
import { err, type Result } from "@seatd/host/result";
import type { ConnectionHooks, ListenRefusal } from "#server/socket-listener.port.ts";
import { createUnixSocketListener } from "./socket-listener.adapter.ts";

/** The options the adapter gives `Bun.listen`, as far as the fake reads them. */
interface FakeUnixOptions {
  readonly unix: string;
}

const SEAL_REFUSAL = "cannot seal the holder socket";
const STOP_FAILURE = "the unsealed socket would not stop";

/** A `Bun.listen` that binds nothing and whose listener throws when it is stopped. */
function listenThatCannotStop(
  options: Bun.TCPSocketListenOptions<undefined>,
): Bun.TCPSocketListener<undefined>;
function listenThatCannotStop(options: FakeUnixOptions): Bun.UnixSocketListener<undefined>;
function listenThatCannotStop(
  options: Bun.TCPSocketListenOptions<undefined> | FakeUnixOptions,
): Bun.TCPSocketListener<undefined> | Bun.UnixSocketListener<undefined> {
  if (!("unix" in options)) {
    throw new Error("the listener under test binds a unix socket");
  }
  return {
    stop: (): void => {
      throw new Error(STOP_FAILURE);
    },
    ref: (): void => undefined,
    unref: (): void => undefined,
    reload: (): void => undefined,
    data: undefined,
    unix: options.unix,
    [Symbol.dispose]: (): void => undefined,
  };
}

let originalListen: typeof Bun.listen;
beforeEach(() => {
  originalListen = Bun.listen;
  Bun.listen = listenThatCannotStop;
});
afterEach(() => {
  Bun.listen = originalListen;
});

const idleHooks: ConnectionHooks = {
  received: (): void => undefined,
  drained: (): void => undefined,
  closed: (): void => undefined,
};

test("a refused seal whose socket then fails to stop refuses the listen with both reasons", async () => {
  const refusingSeal = (): Result<void, ListenRefusal> => err({ reason: SEAL_REFUSAL });
  const refused = await createUnixSocketListener({ seal: refusingSeal }).listen({
    socketPath: "/tmp/seatd-holder-test-unstoppable.sock",
    handler: { opened: (): ConnectionHooks => idleHooks },
  });
  expect(refused.ok).toBe(false);
  expect(refused.ok === false && refused.error.reason).toBe(
    `${SEAL_REFUSAL} (stopping unsealed socket failed: ${STOP_FAILURE})`,
  );
});
