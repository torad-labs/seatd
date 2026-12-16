import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, type Result } from "#kernel/result.ts";
import type { ConnectionHooks, ListenRefusal } from "#server/socket-listener.port.ts";
import { createUnixSocketListener } from "./socket-listener.adapter.ts";

/** What the adapter reads of a peer: it writes, ends and terminates, and nothing else. */
interface FakePeer {
  write(chunk: Uint8Array): number;
  end(): void;
  terminate(): void;
}

/** The callbacks the adapter hands Bun. Optional, as Bun types them. */
interface PeerHandlers {
  open?(peer: FakePeer): void;
  drain?(peer: FakePeer): void;
  close?(peer: FakePeer): void;
  error?(peer: FakePeer, error: Error): void;
  // biome-ignore lint/complexity/useLiteralKeys: ast-grep bans the identifier `data` in a type declaration
  ["data"]?(peer: FakePeer, chunk: Uint8Array): void;
}

/** The callbacks once the test has seen that all five are there. */
type CapturedSocket = Required<PeerHandlers>;

/** The options the adapter gives `Bun.listen`, as far as the fake reads them. */
interface FakeUnixOptions {
  readonly unix: string;
  readonly socket: PeerHandlers;
}

interface HookCounts {
  received: number;
  drained: number;
  closed: number;
}

/** The bytes of a chunk do not matter to these tests, only that one arrives. */
const UNOPENED_PEER_CHUNK = new TextEncoder().encode("from a peer never opened");
const LATE_CHUNK = new TextEncoder().encode("after the close");

let captured: PeerHandlers | undefined;
/** What stopping the fake listener throws, when a test wants its stop to fail. */
let stopFailure: Error | undefined;

/** A `Bun.listen` that binds nothing and keeps the callbacks it was given. */
function fakeListen(options: Bun.TCPSocketListenOptions<undefined>): Bun.TCPSocketListener<undefined>;
function fakeListen(options: FakeUnixOptions): Bun.UnixSocketListener<undefined>;
function fakeListen(
  options: Bun.TCPSocketListenOptions<undefined> | FakeUnixOptions,
): Bun.TCPSocketListener<undefined> | Bun.UnixSocketListener<undefined> {
  if (!("unix" in options)) {
    throw new Error("the listener under test binds a unix socket");
  }
  captured = options.socket;
  return {
    stop: (): void => {
      if (stopFailure !== undefined) {
        throw stopFailure;
      }
    },
    ref: (): void => undefined,
    unref: (): void => undefined,
    reload: (): void => undefined,
    data: undefined,
    unix: options.unix,
    [Symbol.dispose]: (): void => undefined,
  };
}

/** Replaces `Bun.listen` with the fake for the tests of the describe that calls it. */
function useFakeListen(): void {
  let originalListen: typeof Bun.listen;
  beforeEach(() => {
    originalListen = Bun.listen;
    captured = undefined;
    stopFailure = undefined;
    Bun.listen = fakeListen;
  });
  afterEach(() => {
    Bun.listen = originalListen;
  });
}

function absoluteSocketPath(): AbsolutePath {
  const parsed = parseAbsolutePath("/tmp/seatd-test-late-callback.sock");
  if (!parsed.ok) {
    throw new Error("bad path");
  }
  return parsed.value;
}

function fakePeer(terminate: () => void = (): void => undefined): FakePeer {
  return {
    write: (chunk: Uint8Array): number => chunk.length,
    end: (): void => undefined,
    terminate,
  };
}

function countingHooks(counts: HookCounts): ConnectionHooks {
  return {
    received: (): void => {
      counts.received += 1;
    },
    drained: (): void => {
      counts.drained += 1;
    },
    closed: (): void => {
      counts.closed += 1;
    },
  };
}

function requiredHandlers(handlers: PeerHandlers | undefined): CapturedSocket {
  if (handlers === undefined) {
    throw new Error("no capture");
  }
  const { open, drain, close, error, data: onData } = handlers;
  if (open === undefined || drain === undefined || close === undefined) {
    throw new Error("the listener gave Bun no open, drain or close");
  }
  if (error === undefined || onData === undefined) {
    throw new Error("the listener gave Bun no error or data");
  }
  return { open, drain, close, error, data: onData };
}

/** Starts the listener under test, whose server side answers with these hooks, and returns what Bun was given. */
async function listenWith(hooks: ConnectionHooks): Promise<CapturedSocket> {
  await createUnixSocketListener().listen({
    socketPath: absoluteSocketPath(),
    handler: { opened: (): ConnectionHooks => hooks },
  });
  return requiredHandlers(captured);
}

async function listenCounting(): Promise<{ socket: CapturedSocket; counts: HookCounts }> {
  const counts: HookCounts = { received: 0, drained: 0, closed: 0 };
  return { socket: await listenWith(countingHooks(counts)), counts };
}

describe("unix socket listener late callbacks", () => {
  useFakeListen();

  test("data and drain for an unknown peer do not throw and do not call hooks", async () => {
    const { socket, counts } = await listenCounting();
    const unknown = fakePeer();
    expect(() => socket.data(unknown, UNOPENED_PEER_CHUNK)).not.toThrow();
    expect(() => socket.drain(unknown)).not.toThrow();
    expect(() => socket.close(unknown)).not.toThrow();
    expect(counts.received).toBe(0);
    expect(counts.drained).toBe(0);
  });

  test("a trailing data after close is ignored and does not throw", async () => {
    const { socket, counts } = await listenCounting();
    const peer = fakePeer();
    socket.open(peer);
    expect(counts.received).toBe(0);
    socket.data(peer, LATE_CHUNK);
    expect(counts.received).toBe(1);

    socket.close(peer);
    expect(counts.closed).toBe(1);

    // Late data after the close's delete — this is the crash path before the fix.
    expect(() => socket.data(peer, LATE_CHUNK)).not.toThrow();
    expect(counts.received).toBe(1);
    expect(counts.closed).toBe(1);

    // Duplicate close is also ignored.
    expect(() => socket.close(peer)).not.toThrow();
    expect(counts.closed).toBe(1);
  });

  test("a trailing drain after close is ignored and does not throw (backpressure race)", async () => {
    const { socket, counts } = await listenCounting();
    const peer = fakePeer();
    socket.open(peer);
    // Simulate the backpressure race: drain was scheduled when write took less than flood,
    // but close deletes the entry before Bun fires drain.
    socket.close(peer);
    expect(counts.closed).toBe(1);
    expect(counts.drained).toBe(0);

    expect(() => socket.drain(peer)).not.toThrow();
    expect(counts.drained).toBe(0);
    expect(counts.closed).toBe(1);

    // A second drain is also harmless.
    expect(() => socket.drain(peer)).not.toThrow();
    expect(counts.drained).toBe(0);
  });
});

describe("unix socket listener live callbacks", () => {
  useFakeListen();

  test("data and drain before close still reach the hooks", async () => {
    const { socket, counts } = await listenCounting();
    const peer = fakePeer();
    socket.open(peer);
    socket.data(peer, new Uint8Array([1]));
    socket.drain(peer);
    expect(counts.received).toBe(1);
    expect(counts.drained).toBe(1);
  });

  test("error forces terminate and close still runs exactly once", async () => {
    const { socket, counts } = await listenCounting();
    let terminateCalls = 0;
    const peer = fakePeer((): void => {
      terminateCalls += 1;
    });
    socket.open(peer);
    socket.error(peer, new Error("boom"));
    expect(terminateCalls).toBe(1);
    // Bun will later deliver close; first close should run closed, second is ignored.
    socket.close(peer);
    expect(counts.closed).toBe(1);
    socket.close(peer);
    expect(counts.closed).toBe(1);
  });
});

describe("unix socket listener refused seal", () => {
  useFakeListen();

  test("a refused seal whose socket then fails to stop refuses the listen with both reasons", async () => {
    stopFailure = new Error("the unsealed socket would not stop");
    const refusingSeal = (): Result<void, ListenRefusal> => err({ reason: "cannot seal the socket" });
    const refused = await createUnixSocketListener({ seal: refusingSeal }).listen({
      socketPath: absoluteSocketPath(),
      handler: { opened: (): ConnectionHooks => countingHooks({ received: 0, drained: 0, closed: 0 }) },
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.error.reason).toBe(
      "cannot seal the socket (stopping unsealed socket failed: the unsealed socket would not stop)",
    );
  });
});
