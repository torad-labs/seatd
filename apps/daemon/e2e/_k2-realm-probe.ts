import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { readInboundFrame } from "@seatd/protocol/inbound-frame";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ErrorResponseFrame, OkResponseFrame, SeatEventMessage } from "@seatd/protocol/messages.types";
import { ROOT_FILE } from "@seatd/protocol/root-folder";

const MAX_EVENT_SAMPLES = 4;
const EVENT_WAIT_MS = 150;
const FIRST_EVENT_MS = 3000;

const [, , root, workspace, marker, siblingSeat, observedSeat, ownedChild, hostMessageId]: string[] =
  process.argv;
if (
  root === undefined ||
  workspace === undefined ||
  marker === undefined ||
  siblingSeat === undefined ||
  observedSeat === undefined ||
  ownedChild === undefined ||
  hostMessageId === undefined
) {
  throw new Error("missing k2 probe arguments");
}

const token = (await Bun.file(`${root}/${ROOT_FILE.hostToken}`).text()).trim();
const socketPath = `${root}/${ROOT_FILE.socket}`;

type ReplyFrame = OkResponseFrame | ErrorResponseFrame;

interface RawConn {
  call(verb: string, args?: JsonObject): Promise<ReplyFrame>;
  nextEvent(timeoutMs: number): Promise<SeatEventMessage | undefined>;
  close(): void;
}

interface ConnQueues {
  readonly decoder: FrameDecoder;
  readonly replies: ReplyFrame[];
  readonly events: SeatEventMessage[];
  readonly replyWaiters: ((frame: ReplyFrame) => void)[];
  readonly eventWaiters: ((event: SeatEventMessage) => void)[];
}

function deliverReply(queues: ConnQueues, response: ReplyFrame): void {
  const waiter = queues.replyWaiters.shift();
  if (waiter === undefined) {
    queues.replies.push(response);
  } else {
    waiter(response);
  }
}

function deliverEvent(queues: ConnQueues, event: SeatEventMessage): void {
  const waiter = queues.eventWaiters.shift();
  if (waiter === undefined) {
    queues.events.push(event);
  } else {
    waiter(event);
  }
}

function handleChunk(queues: ConnQueues, chunk: Uint8Array): void {
  const decoded = queues.decoder.push(chunk);
  for (const frame of decoded.frames) {
    if (frame.kind === "payload") {
      const parsed = readInboundFrame(frame.payload);
      if (parsed.ok) {
        if (parsed.value.kind === "response") {
          deliverReply(queues, parsed.value.response);
        } else {
          deliverEvent(queues, parsed.value.event);
        }
      }
    }
  }
}

function waitForReply(queues: ConnQueues): Promise<ReplyFrame> {
  const existing = queues.replies.shift();
  if (existing !== undefined) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve) => queues.replyWaiters.push(resolve));
}

function waitForEvent(queues: ConnQueues, timeoutMs: number): Promise<SeatEventMessage | undefined> {
  const existing = queues.events.shift();
  if (existing !== undefined) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const index = queues.eventWaiters.indexOf(onEvent);
      if (index >= 0) {
        queues.eventWaiters.splice(index, 1);
      }
      resolve(undefined);
    }, timeoutMs);
    function onEvent(event: SeatEventMessage): void {
      clearTimeout(timer);
      resolve(event);
    }
    queues.eventWaiters.push(onEvent);
  });
}

function writeFrame(socket: Bun.Socket<undefined>, payload: JsonObject): void {
  const encoded = encodeFrame(payload);
  if (!encoded.ok) {
    throw new Error(`frame too large: ${encoded.error.byteLength}`);
  }
  socket.write(encoded.value);
}

async function connectRaw(): Promise<RawConn> {
  const queues: ConnQueues = {
    decoder: new FrameDecoder(),
    replies: [],
    events: [],
    replyWaiters: [],
    eventWaiters: [],
  };
  const socket = await Bun.connect<undefined>({
    unix: socketPath,
    socket: {
      data(_socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        handleChunk(queues, chunk);
      },
    },
  });
  writeFrame(socket, { token });
  const hello = await waitForReply(queues);
  if (!hello.ok) {
    socket.end();
    throw new Error(`auth failed: ${hello.error} ${hello.reason}`);
  }
  return {
    async call(verb: string, args?: JsonObject): Promise<ReplyFrame> {
      let frame: JsonObject = { verb };
      if (args !== undefined) {
        frame = { verb, args };
      }
      writeFrame(socket, frame);
      return await waitForReply(queues);
    },
    nextEvent(timeoutMs: number): Promise<SeatEventMessage | undefined> {
      return waitForEvent(queues, timeoutMs);
    },
    close(): void {
      socket.end();
    },
  };
}

const conn: RawConn = await connectRaw();
const subConn: RawConn = await connectRaw();
try {
  const listed = await conn.call("list");
  const subAck = await subConn.call("subscribeEvents", { scope: "all" });
  await Bun.write(`${marker}.subscribed`, "ready");
  const childRead = await conn.call("status", { seat: ownedChild });
  const observeRead = await conn.call("status", { seat: observedSeat });
  const observeKill = await conn.call("kill", { seat: observedSeat });
  const siblingRead = await conn.call("status", { seat: siblingSeat });
  const siblingSend = await conn.call("sendMessage", { seat: siblingSeat, text: "probe" });
  const logOutside = await conn.call("logOutput", { seat: ownedChild, path: "/tmp/k2-escape.log" });
  const logTraversal = await conn.call("logOutput", {
    seat: ownedChild,
    path: `${workspace}/../k2-escape.log`,
  });
  const logSymlinkEscape = await conn.call("logOutput", {
    seat: ownedChild,
    path: `${workspace}/escape-link/outside.log`,
  });
  const logInside = await conn.call("logOutput", {
    seat: ownedChild,
    path: `${workspace}/allowed.log`,
  });
  const untargetedBuilds = await conn.call("builds", {});
  const untargetedProcesses = await conn.call("processEvents", { root: process.pid });
  const isolationStatus = await conn.call("isolationStatus", {});
  const attemptLeases = await conn.call("attemptLeases", { action: "list" });
  const taskSignals = await conn.call("taskSignals", { action: "list" });
  const fleetVerify = await conn.call("fleet", { action: "snapshot" });
  const withdrawHostMsg = await conn.call("withdrawMessage", { messageId: hostMessageId });

  const seenEvents: string[] = [];
  let waitMs = FIRST_EVENT_MS;
  for (let i = 0; i < MAX_EVENT_SAMPLES; i += 1) {
    const ev = await subConn.nextEvent(waitMs);
    waitMs = EVENT_WAIT_MS;
    if (ev === undefined) {
      break;
    }
    seenEvents.push(`${ev.kind}:${ev.seat}`);
  }

  await Bun.write(
    marker,
    JSON.stringify({
      listed,
      subAck,
      childRead,
      observeRead,
      observeKill,
      siblingRead,
      siblingSend,
      logOutside,
      logTraversal,
      logSymlinkEscape,
      logInside,
      untargetedBuilds,
      untargetedProcesses,
      isolationStatus,
      attemptLeases,
      taskSignals,
      fleetVerify,
      withdrawHostMsg,
      seenEvents,
    }),
  );
} finally {
  conn.close();
  subConn.close();
}
