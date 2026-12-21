import { afterAll, describe, expect, test } from "bun:test";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type {
  ConnectionHooks,
  ListenRefusal,
  RunningListener,
  ServerConnectionHandler,
  Transport,
} from "#server/socket-listener.port.ts";
import { createUnixSocketListener } from "./socket-listener.adapter.ts";

/** How many characters of a UUID tell runs and sockets apart. */
const UNIQUE_SUFFIX_LENGTH = 8;
/**
 * A folder of this run's own, removed when the file's tests are done. A name fixed under /tmp is shared by every run
 * on the machine, and one a different user's run left there cannot be written to.
 */
const ROOT: string = ownRoot();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** How long a test waits for something to happen before it fails. */
const WAIT_DEADLINE_MS = 5000;
const POLL_INTERVAL_MS = 5;

const BYTES_PER_KIBIBYTE = 1024;
/** Far more than the kernel's send buffer, so one write cannot take it all. */
const FLOOD_BYTES: number = 2 * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
const LETTER_A = 65;

const IDLE_HOOKS: ConnectionHooks = {
  received: (): void => undefined,
  drained: (): void => undefined,
  closed: (): void => undefined,
};
const IDLE_HANDLER: ServerConnectionHandler = { opened: (): ConnectionHooks => IDLE_HOOKS };

function ownRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-usock.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(`no folder for the test sockets: ${made.stderr.toString().trim()}`);
  }
  return made.stdout.toString().trim();
}

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", "--", ROOT]);
});

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test socket path refused: ${raw}`);
  }
  return parsed.value;
}

/** Each test owns a path of its own, so the concurrent integration tests never share a name. */
function socketPathFor(caseName: string): AbsolutePath {
  const unique = crypto.randomUUID().slice(0, UNIQUE_SUFFIX_LENGTH);
  return absolute(`${ROOT}/${caseName}/${unique}.sock`);
}

/** `Bun.write` creates the parent folders, so one sibling file ensures the test's directory. */
async function ensureRootFor(socketPath: AbsolutePath): Promise<void> {
  const marker = `${socketPath}.init`;
  await Bun.write(marker, "x");
  await Bun.file(marker).delete();
}

async function removeQuietly(raw: string): Promise<void> {
  try {
    await Bun.file(raw).delete();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

async function untilTrue(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_DEADLINE_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`never happened: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

interface ServerSide {
  readonly received: string[];
  transport: Transport | undefined;
  isDrained: boolean;
  isClosed: boolean;
}

interface TrackedServer {
  readonly seen: ServerSide;
  opened(transport: Transport): ConnectionHooks;
}

function trackServer(): TrackedServer {
  const seen: ServerSide = { received: [], transport: undefined, isDrained: false, isClosed: false };
  return {
    seen,
    opened: (transport: Transport): ConnectionHooks => {
      seen.transport = transport;
      return {
        received: (chunk: Uint8Array): void => {
          seen.received.push(decoder.decode(chunk));
        },
        drained: (): void => {
          seen.isDrained = true;
        },
        closed: (): void => {
          seen.isClosed = true;
        },
      };
    },
  };
}

interface ClientOptions {
  readonly socketPath: AbsolutePath;
  readonly received: string[];
  onClosed(): void;
}

async function connectClient(options: ClientOptions): Promise<{
  write(bytes: Uint8Array): number;
  terminate(): void;
}> {
  const peer = await Bun.connect({
    unix: options.socketPath,
    socket: {
      open: () => undefined,
      data: (_peer: Bun.Socket<undefined>, chunk: Uint8Array): void => {
        options.received.push(decoder.decode(chunk));
      },
      drain: () => undefined,
      close: () => options.onClosed(),
      error: () => undefined,
      connectError: () => {
        throw new Error(`could not connect to ${options.socketPath}`);
      },
    },
  });
  return peer;
}

interface TrackedListen {
  readonly socketPath: AbsolutePath;
  readonly seen: ServerSide;
  readonly bound: Result<RunningListener, ListenRefusal>;
}

/** Binds a listener at a path of the case's own, with its server side tracked. */
async function listenTracked(caseName: string): Promise<TrackedListen> {
  const socketPath = socketPathFor(caseName);
  await ensureRootFor(socketPath);
  const { seen, opened } = trackServer();
  const bound = await createUnixSocketListener().listen({ socketPath, handler: { opened } });
  return { socketPath, seen, bound };
}

describe("unix socket listener", () => {
  test("binds, accepts, and moves bytes both ways", async () => {
    const { socketPath, seen, bound } = await listenTracked("exchange");
    expect(bound.ok).toBe(true);
    if (!bound.ok) {
      return;
    }
    const clientReceived: string[] = [];
    let isClientClosed = false;
    const client = await connectClient({
      socketPath,
      received: clientReceived,
      onClosed: () => {
        isClientClosed = true;
      },
    });
    try {
      await untilTrue(() => seen.transport !== undefined, "the server opens the connection");
      client.write(encoder.encode("hello"));
      await untilTrue(() => seen.received.join("").includes("hello"), "the server sees the client's bytes");
      seen.transport?.write(encoder.encode("world"));
      await untilTrue(() => clientReceived.join("").includes("world"), "the client sees the server's bytes");
      expect(isClientClosed).toBe(false);
      expect(seen.isClosed).toBe(false);
    } finally {
      client.terminate();
      await bound.value.stop();
      await removeQuietly(socketPath);
    }
  });

  test("signals drain after the socket stops taking bytes", async () => {
    const { socketPath, seen, bound } = await listenTracked("drain");
    expect(bound.ok).toBe(true);
    if (!bound.ok) {
      return;
    }
    const client = await connectClient({ socketPath, received: [], onClosed: () => undefined });
    try {
      await untilTrue(() => seen.transport !== undefined, "the server opens the connection");
      const flood = new Uint8Array(FLOOD_BYTES).fill(LETTER_A);
      const taken = seen.transport?.write(flood) ?? flood.length;
      expect(taken).toBeLessThan(flood.length);
      await untilTrue(() => seen.isDrained, "the server's drained hook runs");
    } finally {
      client.terminate();
      await bound.value.stop();
      await removeQuietly(socketPath);
    }
  });
});

describe("unix socket listener binding", () => {
  test("a second bind is refused while the first is held, then granted after stop", async () => {
    const socketPath = socketPathFor("rebind");
    await ensureRootFor(socketPath);
    const listener = createUnixSocketListener();

    const first = await listener.listen({ socketPath, handler: IDLE_HANDLER });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const second = await listener.listen({ socketPath, handler: IDLE_HANDLER });
    expect(second.ok).toBe(false);

    await first.value.stop();
    const third = await listener.listen({ socketPath, handler: IDLE_HANDLER });
    expect(third.ok).toBe(true);
    if (third.ok) {
      await third.value.stop();
    }
    await removeQuietly(socketPath);
  });

  test("stop unbinds the path while open connections keep theirs", async () => {
    const { socketPath, seen, bound } = await listenTracked("lingering");
    expect(bound.ok).toBe(true);
    if (!bound.ok) {
      return;
    }
    const clientReceived: string[] = [];
    const client = await connectClient({ socketPath, received: clientReceived, onClosed: () => undefined });
    try {
      await untilTrue(() => seen.transport !== undefined, "the server opens the connection");
      client.write(encoder.encode("before"));
      await untilTrue(() => seen.received.join("").includes("before"), "bytes flow before the stop");

      await bound.value.stop();

      client.write(encoder.encode("after"));
      await untilTrue(
        () => seen.received.join("").includes("after"),
        "client bytes still land after the stop",
      );
      seen.transport?.write(encoder.encode("back"));
      await untilTrue(
        () => clientReceived.join("").includes("back"),
        "server bytes still land after the stop",
      );
      expect(seen.isClosed).toBe(false);
    } finally {
      client.terminate();
      await removeQuietly(socketPath);
    }
  });
});

describe("unix socket listener sealing", () => {
  test("a refused seal refuses the listen with its reason and leaves the path free to bind", async () => {
    const socketPath = socketPathFor("refused-seal");
    await ensureRootFor(socketPath);
    const refusingSeal = (): Result<void, ListenRefusal> => err({ reason: "cannot seal the socket" });

    const refused = await createUnixSocketListener({ seal: refusingSeal }).listen({
      socketPath,
      handler: IDLE_HANDLER,
    });
    expect(refused.ok === false && refused.error.reason).toBe("cannot seal the socket");

    // A socket the refusal left bound would refuse this bind, as a held one refuses a second.
    const granted = await createUnixSocketListener({ seal: (): Result<void, ListenRefusal> => ok() }).listen({
      socketPath,
      handler: IDLE_HANDLER,
    });
    expect(granted.ok).toBe(true);
    if (granted.ok) {
      await granted.value.stop();
    }
    await removeQuietly(socketPath);
  });
});
