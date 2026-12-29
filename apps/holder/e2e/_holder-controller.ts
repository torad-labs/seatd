import { type EncodedFrame, encodeHello, encodeSpawn } from "@seatd/holder-protocol/holder-encoders";
import {
  authenticatedFrame,
  controllerProof,
  createHolderFrameDecoder,
} from "@seatd/holder-protocol/holder-frames";
import type { HolderMessage, SpawnFields } from "@seatd/holder-protocol/holder-messages.types";
import {
  CONTROL_CHALLENGE,
  HOLDER_FRAME_KIND,
  HOLDER_PROTOCOL_VERSION,
  PROTECTED_CONTROL,
} from "@seatd/holder-protocol/holder-protocol";
import { readControllerFrame, readHolderFrame } from "@seatd/holder-protocol/holder-readers";
import { type FrameSequence, sequence } from "@seatd/host/control-channel";
import { type RunningHolder, within } from "./_running-holder.ts";

/* A controller that drives a running holder over its real socket, as the feature daemon will. */

interface ControllerState {
  channel?: FrameSequence;
  challenge?(nonce: Uint8Array): void;
  readonly messages: HolderMessage[];
  /** Why each frame the holder wrote that does not read did not, so a test fails on it rather than waits. */
  readonly unreadable: string[];
  readonly waiters: (() => void)[];
}

function _wakeAll(state: ControllerState): void {
  for (const wake of state.waiters.splice(0)) {
    wake();
  }
}

function _read(
  state: ControllerState,
  bytes: Uint8Array,
  decoder: ReturnType<typeof createHolderFrameDecoder>,
): void {
  const pushed = decoder.push(bytes);
  for (const frame of pushed.frames) {
    if (frame.kind === CONTROL_CHALLENGE) {
      state.challenge?.(frame.payload);
    } else {
      const read = readHolderFrame(frame);
      if (!read.ok) {
        state.unreadable.push(`${read.error.frameKind}: ${read.error.reason}`);
      } else if (read.value !== undefined) {
        state.messages.push(read.value);
      }
    }
  }
  _wakeAll(state);
}

function sendFrame(state: ControllerState, socket: Bun.Socket<undefined>, frame: EncodedFrame): void {
  if (!frame.ok) {
    throw new Error("a test frame was too large to encode");
  }
  if (state.channel !== undefined) {
    socket.write(authenticatedFrame(frame.value, state.channel.tag(frame.value)));
    return;
  }
  const [raw] = createHolderFrameDecoder().push(frame.value).frames;
  if (raw === undefined || raw.kind !== HOLDER_FRAME_KIND.hello) {
    throw new Error("missing greeting");
  }
  const read = readControllerFrame(raw);
  if (!read.ok || read.value?.kind !== "hello") {
    throw new Error("bad hello");
  }
  const { protocol, token, capabilities } = read.value;
  const hello = encodeHello({
    protocol,
    token,
    capabilities: [...new Set([...capabilities, PROTECTED_CONTROL])],
  });
  if (!hello.ok) {
    throw new Error("bad greeting");
  }
  state.challenge = (nonce: Uint8Array): void => {
    const channel = sequence(token, { challenge: nonce, pid: process.pid });
    state.channel = channel;
    socket.write(controllerProof(channel.tag(hello.value)));
  };
  socket.write(hello.value);
}

type Welcome = Extract<HolderMessage, { readonly kind: "welcome" }>;

/** A controller on a real socket: what it read, in order, and a way to wait for the next message it wants. */
export interface TestController {
  unsigned(frame: EncodedFrame): void;
  readonly messages: HolderMessage[];
  /** Settles once the holder has closed the connection. */
  readonly closed: Promise<void>;
  send(frame: EncodedFrame): void;
  /** The first message read, from the one at `from` on, that `matches` accepts. */
  waitFor(matches: (message: HolderMessage) => boolean, from?: number): Promise<HolderMessage>;
  close(): void;
}

/** Connects to the holder's socket. Says nothing: a test sends its own `hello`, or calls `controllerOf`. */
export async function connect(socketPath: string): Promise<TestController> {
  const state: ControllerState = { messages: [], unreadable: [], waiters: [] };
  const decoder = createHolderFrameDecoder();
  let settleClosed: () => void = (): void => undefined;
  const closed = new Promise<void>((settle: () => void): void => {
    settleClosed = settle;
  });
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data: (_socket: Bun.Socket<undefined>, bytes: Uint8Array): void => _read(state, bytes, decoder),
      close: (): void => {
        settleClosed();
        _wakeAll(state);
      },
      error: (): void => settleClosed(),
    },
  });
  const waitFor = async (matches: (message: HolderMessage) => boolean, from = 0): Promise<HolderMessage> => {
    for (;;) {
      if (state.unreadable.length > 0) {
        throw new Error(`the holder wrote frames that do not read: ${state.unreadable.join("; ")}`);
      }
      const found = state.messages.slice(from).find(matches);
      if (found !== undefined) {
        return found;
      }
      await new Promise<void>((wake: () => void): void => {
        state.waiters.push(wake);
      });
    }
  };
  return {
    messages: state.messages,
    closed,
    send: (frame: EncodedFrame): void => sendFrame(state, socket, frame),
    unsigned: (frame: EncodedFrame): void => {
      if (!frame.ok) {
        throw new Error("a test frame was too large to encode");
      }
      socket.write(frame.value);
    },
    waitFor: (matches: (message: HolderMessage) => boolean, from?: number): Promise<HolderMessage> =>
      within(waitFor(matches, from), "a message from the holder"),
    close: (): void => {
      socket.end();
    },
  };
}

/** Connects with the root's token, offering nothing, and settles once the holder has handed every held terminal over. */
export async function controllerOf(holder: RunningHolder): Promise<TestController> {
  const { controller } = await controllerOffering(holder, []);
  return controller;
}

/** Connects with the root's token offering `capabilities`, and settles with the holder's welcome after its hand-over. */
export async function controllerOffering(
  holder: RunningHolder,
  capabilities: readonly string[],
): Promise<{ readonly controller: TestController; readonly welcome: Welcome }> {
  const controller = await connect(holder.socketPath);
  controller.send(
    encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: await holder.token(), capabilities }),
  );
  const welcome = await controller.waitFor((message: HolderMessage): boolean => message.kind === "welcome");
  if (welcome.kind !== "welcome") {
    throw new Error("No welcome");
  }
  await controller.waitFor((message: HolderMessage): boolean => message.kind === "heldEnd");
  return { controller, welcome };
}

/** Every byte the `data` frames of terminal `id` carried, or its `replayData` frames', as text. */
export function outputOf(
  messages: readonly HolderMessage[],
  of: { readonly id: number; readonly kind?: "data" | "replayData" },
): string {
  const decoder = new TextDecoder();
  const kind = of.kind ?? "data";
  return messages
    .map((message: HolderMessage): string => {
      if (message.kind === kind && message.id === of.id) {
        return decoder.decode(message.bytes);
      }
      return "";
    })
    .join("");
}

export function spawnOf(request: number, script: string): SpawnFields {
  return {
    request,
    argv: ["/bin/sh", "-c", script],
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
    cols: 80,
    rows: 24,
    terminalName: "xterm-256color",
    tag: { seat: `e2e-${request}` },
  };
}

/** Spawns and settles with the terminal's id once the holder answers `spawned`. */
export async function spawned(controller: TestController, spawn: SpawnFields): Promise<number> {
  controller.send(encodeSpawn(spawn));
  const answer = await controller.waitFor(
    (message: HolderMessage): boolean => message.kind === "spawned" && message.request === spawn.request,
  );
  if (answer.kind !== "spawned") {
    throw new Error("the spawn was not answered spawned");
  }
  return answer.id;
}
