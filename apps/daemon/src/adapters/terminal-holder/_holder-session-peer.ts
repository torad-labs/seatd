import { type EncodedFrame, encodeHeldEnd, encodeWelcome } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { ControllerMessage } from "@seatd/holder-protocol/holder-messages.types";
import { readControllerFrame } from "@seatd/holder-protocol/holder-readers";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { HolderDisconnect, HolderEvents } from "#features/seats/terminal-holder.port.ts";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ChildLaunch } from "#kernel/child-launch.ts";

const WAIT_MS = 2000;
const POLL_MS = 5;

interface ReceivingPeer {
  readonly view: SessionPeer;
  receive(bytes: Uint8Array): void;
  closed(): void;
}

/** The pid the fixture's holder names itself by when a test names none: a number no test's own process is given. */
const FIXTURE_HOLDER_PID = 4242;

function socketPeer(socket: Bun.Socket<undefined>, holderPid: number): ReceivingPeer {
  const decoder = createHolderFrameDecoder();
  const messages: ControllerMessage[] = [];
  const state = { isClosed: false };
  const send = (frame: EncodedFrame): void => {
    if (!frame.ok) {
      throw new Error("The fixture's frame exceeded the holder limit");
    }
    socket.write(frame.value);
  };
  const welcome = (protocol = 1, capabilities: readonly string[] = []): void => {
    send(
      encodeWelcome({
        protocol,
        holder: { pid: holderPid, instance: "fixture-holder", startedAt: 1 },
        capabilities,
        replayBytes: 1024,
        build: { kind: "source", bun: "1.4.5" },
      }),
    );
  };
  return {
    view: {
      messages,
      get isClosed(): boolean {
        return state.isClosed;
      },
      send,
      welcome,
      handOver: (): void => {
        welcome();
        send(encodeHeldEnd());
      },
      close: (): void => socket.terminate(),
    },
    receive: (bytes: Uint8Array): void => {
      const pushed = decoder.push(bytes);
      if (pushed.failure !== undefined) {
        throw new Error(`The controller sent a broken frame: ${pushed.failure.kind}`);
      }
      for (const frame of pushed.frames) {
        const read = readControllerFrame(frame);
        if (!read.ok || read.value === undefined) {
          throw new Error("The controller sent an unreadable frame");
        }
        messages.push(read.value);
      }
    },
    closed: (): void => {
      state.isClosed = true;
    },
  };
}

interface Listening {
  /** Stops answering: the socket is closed and its file removed, so every later connect fails at once. */
  refuse(): Promise<void>;
  /** Closes every connection and the server; a second call does nothing. */
  stop(): void;
}

function listen(
  socketPath: string,
  place: { readonly peers: SessionPeer[]; readonly holderPid: number },
): Listening {
  const { peers, holderPid } = place;
  const sockets = new Map<Bun.Socket<undefined>, ReceivingPeer>();
  const server = Bun.listen<undefined>({
    unix: socketPath,
    socket: {
      open: (socket: Bun.Socket<undefined>): void => {
        const peer = socketPeer(socket, holderPid);
        peers.push(peer.view);
        sockets.set(socket, peer);
      },
      data: (socket: Bun.Socket<undefined>, bytes: Uint8Array): void => sockets.get(socket)?.receive(bytes),
      close: (socket: Bun.Socket<undefined>): void => {
        sockets.get(socket)?.closed();
        sockets.delete(socket);
      },
    },
  });
  let isListening = true;
  const stop = (): void => {
    if (!isListening) {
      return;
    }
    isListening = false;
    for (const socket of sockets.keys()) {
      socket.terminate();
    }
    server.stop(true);
  };
  return {
    refuse: async (): Promise<void> => {
      stop();
      if ((await Bun.spawn(["rm", "-f", socketPath]).exited) !== 0) {
        throw new Error("The holder fixture socket could not be removed");
      }
    },
    stop,
  };
}

async function makeRoot(stack: AsyncDisposableStack): Promise<AbsolutePath> {
  const rootDir = absolute(`/tmp/seatd-holder-session-${crypto.randomUUID()}`);
  if ((await Bun.spawn(["mkdir", "-m", "700", rootDir]).exited) !== 0) {
    throw new Error("The holder fixture root could not be created");
  }
  stack.defer(async () => {
    if ((await Bun.spawn(["rm", "-rf", rootDir]).exited) !== 0) {
      throw new Error("The holder fixture root could not be removed");
    }
  });
  return rootDir;
}

export async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const result = read();
    if (result !== undefined) {
      return result;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error("Framed holder fixture did not reach its expected boundary");
}

export interface SessionPeer {
  readonly messages: readonly ControllerMessage[];
  readonly isClosed: boolean;
  send(frame: EncodedFrame): void;
  welcome(protocol?: number, capabilities?: readonly string[]): void;
  handOver(): void;
  close(): void;
}

export interface SessionPeerRig extends AsyncDisposable {
  readonly rootDir: AbsolutePath;
  /** A launch no test here takes: they run as a systemd service, whose daemon never starts a holder. */
  readonly launch: ChildLaunch;
  readonly socketPath: string;
  readonly token: string;
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly events: HolderEvents;
  readonly disconnected: readonly HolderDisconnect[];
  readonly output: readonly Uint8Array[];
  peer(index?: number): Promise<SessionPeer>;
  /** No holder answers from here on: every later connect is refused at once. */
  refuse(): Promise<void>;
}

/**
 * A framed Unix peer, without a PTY or child process. Each connection has its own decoder. `holderPid` is the pid its
 * welcome names the holder by.
 */
export async function sessionPeerRig(options: { readonly holderPid?: number } = {}): Promise<SessionPeerRig> {
  const stack = new AsyncDisposableStack();
  try {
    const rootDir = await makeRoot(stack);
    const socketPath = `${rootDir}/holder.sock`;
    const token = "fixture-token";
    const peers: SessionPeer[] = [];
    const clock = createManualClock();
    const logger = createMemoryLogger();
    const disconnected: HolderDisconnect[] = [];
    const output: Uint8Array[] = [];
    await Bun.write(`${rootDir}/holder.token`, token);
    const listening = listen(socketPath, { peers, holderPid: options.holderPid ?? FIXTURE_HOLDER_PID });
    stack.defer(listening.stop);
    return {
      rootDir,
      launch: { command: ["false"], env: {} },
      socketPath,
      token,
      clock,
      logger,
      disconnected,
      output,
      events: {
        output: (_id: number, bytes: Uint8Array): void => {
          output.push(bytes);
        },
        exited: (): void => undefined,
        stopping: (): void => undefined,
        disconnected: (cause: HolderDisconnect): void => {
          disconnected.push(cause);
        },
      },
      peer: (index = 0): Promise<SessionPeer> =>
        waitFor(() => {
          const peer = peers[index];
          if (peer?.messages.some((message) => message.kind === "hello")) {
            return peer;
          }
        }),
      refuse: (): Promise<void> => listening.refuse(),
      [Symbol.asyncDispose]: (): Promise<void> => stack.disposeAsync(),
    };
  } catch (error) {
    await stack.disposeAsync();
    throw error;
  }
}
