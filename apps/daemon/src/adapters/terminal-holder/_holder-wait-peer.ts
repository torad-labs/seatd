import { type EncodedFrame, encodeHeldEnd, encodeWelcome } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type {
  ControllerMessage,
  ObserveWaitMessage,
  WaitObservedFields,
} from "@seatd/holder-protocol/holder-messages.types";
import { TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { readControllerFrame } from "@seatd/holder-protocol/holder-readers";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { HolderConnection } from "#features/seats/terminal-holder.port.ts";
import { openSession } from "./holder-session.ts";

const WAIT_MS = 2000;
const POLL_MS = 5;
/** Where the session's clock starts: well after the epoch, so a reply sampled at 1 is older than any request. */
const CLOCK_START_MS = 1_000_000;

function send(socket: Bun.Socket<undefined>, frame: EncodedFrame): void {
  if (!frame.ok) {
    throw new Error("Fixture frame exceeded limit");
  }
  socket.write(frame.value);
}

function welcome(socket: Bun.Socket<undefined>, isSupported: boolean): void {
  let capabilities: readonly string[] = [];
  if (isSupported) {
    capabilities = [TERMINAL_WAIT_CAPABILITY];
  }
  send(
    socket,
    encodeWelcome({
      protocol: 1,
      holder: { pid: 4242, instance: "fixture-holder", startedAt: Date.now() },
      capabilities,
      replayBytes: 1024,
      build: { kind: "source", bun: "1.4.5" },
    }),
  );
  send(socket, encodeHeldEnd());
}

/**
 * A socket file under /tmp, which every platform has: an abstract name ("\0…") is Linux's alone. Bun removes the
 * file when its listener stops.
 */
function waitSocketPath(): string {
  return `/tmp/seatd-wait-${crypto.randomUUID()}.sock`;
}

export interface WaitPeer {
  readonly connection: HolderConnection;
  /** The session's clock: evidence deadlines move only when a test advances it. */
  readonly clock: ManualClock;
  readonly messages: readonly ControllerMessage[];
  readonly output: number[];
  request(index?: number): Promise<ObserveWaitMessage>;
  send(frame: EncodedFrame): void;
  close(): void;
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
/** The holder's reply that its pane waits for input, sampled at `sampledAt` on the session's clock. */
export function positive(request: ObserveWaitMessage, sampledAt: number): WaitObservedFields {
  return {
    request: request.request,
    id: request.id,
    pid: request.pid,
    startIdentity: request.startIdentity,
    holderInstance: request.holderInstance,
    sampledAt,
    cpuTicks: 42,
    hasTerminalInputWait: true,
    reason: "The holder confirmed input on its owned PTY.",
  };
}
/** Only the holder socket edge is simulated; the controller/session/coalescer are the real adapter. */
export async function waitPeer(options: { readonly isSupported?: boolean } = {}): Promise<WaitPeer> {
  const socketPath = waitSocketPath();
  const decoder = createHolderFrameDecoder();
  const messages: ControllerMessage[] = [];
  const output: number[] = [];
  let peer: Bun.Socket<undefined> | undefined;
  const server = Bun.listen<undefined>({
    unix: socketPath,
    socket: {
      data: (socket: Bun.Socket<undefined>, bytes: Uint8Array): void => {
        peer = socket;
        for (const frame of decoder.push(bytes).frames) {
          const result = readControllerFrame(frame);
          if (result.ok && result.value !== undefined) {
            messages.push(result.value);
            if (result.value.kind === "hello") {
              welcome(socket, options.isSupported !== false);
            }
          }
        }
      },
    },
  });
  const clock = createManualClock(CLOCK_START_MS);
  const connected = await openSession({
    socketPath,
    token: "private-fixture-token",
    logger: createMemoryLogger(),
    clock,
    deadline: CLOCK_START_MS + WAIT_MS,
    events: {
      output: (id: number): void => {
        output.push(id);
      },
      exited: (): void => undefined,
      stopping: (): void => undefined,
      disconnected: (): void => undefined,
    },
  });
  if (!connected.ok) {
    server.stop(true);
    throw new Error(connected.error.reason);
  }
  return {
    connection: connected.value,
    clock,
    messages,
    output,
    request: (index = 0) =>
      waitFor(
        () =>
          messages.filter((message): message is ObserveWaitMessage => message.kind === "observeWait")[index],
      ),
    send: (frame: EncodedFrame): void => {
      if (peer === undefined) {
        throw new Error("No fixture peer: the controller has not connected yet");
      }
      send(peer, frame);
    },
    close: (): void => {
      peer?.terminate();
      server.stop(true);
    },
  };
}
