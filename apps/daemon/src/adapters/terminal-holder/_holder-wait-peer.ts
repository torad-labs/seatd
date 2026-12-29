import { type EncodedFrame, encodeHeldEnd } from "@seatd/holder-protocol/holder-encoders";
import type {
  ControllerMessage,
  ObserveWaitMessage,
  WaitObservedFields,
} from "@seatd/holder-protocol/holder-messages.types";
import { TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type { ManualClock } from "@seatd/host/manual-clock.memory";
import type { HolderConnection } from "#features/seats/terminal-holder.port.ts";
import { sessionPeerRig, waitFor } from "./_holder-session-peer.ts";
import { openSession } from "./holder-session.ts";

const HANDOVER_MS = 2000;
/** Where the session's clock starts: well after the epoch, so a reply sampled at 1 is older than any request. */
const CLOCK_START_MS = 1_000_000;

export interface WaitPeer extends AsyncDisposable {
  readonly connection: HolderConnection;
  /** The session's clock: evidence deadlines move only when a test advances it. */
  readonly clock: ManualClock;
  readonly messages: readonly ControllerMessage[];
  readonly output: readonly Uint8Array[];
  request(index?: number): Promise<ObserveWaitMessage>;
  send(frame: EncodedFrame): void;
  close(): void;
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

/** A live session with a holder that offers the terminal wait, or not, and holds no terminal. */
export async function waitPeer(options: { readonly isSupported?: boolean } = {}): Promise<WaitPeer> {
  const rig = await sessionPeerRig();
  rig.clock.advance(CLOCK_START_MS);
  const connecting = openSession({ ...rig, deadline: rig.clock.monotonicMs() + HANDOVER_MS });
  const peer = await rig.peer();
  const capabilities: string[] = [];
  if (options.isSupported !== false) {
    capabilities.push(TERMINAL_WAIT_CAPABILITY);
  }
  peer.welcome(1, capabilities);
  peer.send(encodeHeldEnd());
  const connected = await connecting;
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  return {
    connection: connected.value,
    clock: rig.clock,
    messages: peer.messages,
    output: rig.output,
    request: (index = 0) =>
      waitFor(
        () =>
          peer.messages.filter((message): message is ObserveWaitMessage => message.kind === "observeWait")[
            index
          ],
      ),
    send: peer.send,
    close: peer.close,
    [Symbol.asyncDispose]: () => rig[Symbol.asyncDispose](),
  };
}
