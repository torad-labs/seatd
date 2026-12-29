import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import {
  MANAGED_CAPABILITY,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  MANAGED_LAUNCH_TAKEOVER_CAPABILITY,
  type ManagedReply,
  type ManagedRequest,
  readManagedReply,
} from "@seatd/protocol/managed-pipes";
import { err, malformed, ok, type Result } from "@seatd/protocol/protocol-result";
import { WAIT_ANSWER_GRACE_MS, WAIT_TIMEOUT_ARGUMENT } from "@seatd/protocol/waits";
import { type ClientFailure, closedFailure } from "./client-failure.ts";
import { inboxStoreVerbsOf } from "./inbox-store-verbs.service.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import { nameVerbsOf } from "./name-verbs.service.ts";
import { pipeControlVerbsOf } from "./pipe-control-verbs.service.ts";
import { connectPrograms } from "./program-client.service.ts";
import { seatDoneVerbsOf } from "./seat-done-verbs.service.ts";
import type {
  ClientEvent,
  SeatdClient,
  SeatdClientOptions,
  WaitingCallConnection,
  WaitingCallRequest,
} from "./seatd-client.types.ts";
import { verbsOf } from "./seatd-client-verbs.service.ts";
import { openSeatdConnection, type SeatdConnection } from "./seatd-connection.service.ts";
import { withWaitingConnections } from "./seatd-waits.service.ts";
import { signalLeaderVerbsOf } from "./signal-leader-verbs.service.ts";
import { submitDraftVerbsOf } from "./submit-draft-verbs.service.ts";
import { subscribeEventsVerbsOf } from "./subscribe-events-verbs.service.ts";

/** The client over a connection: the verbs, what the connection knows about itself, and its capabilities. */
function clientOver(
  connection: SeatdConnection,
  options: SeatdClientOptions & { readonly lifetime: AbortController },
): SeatdClient {
  const { lifetime } = options;
  const programs = connectPrograms(
    options.socketPath,
    { token: options.token, ...(options.role !== undefined && { role: options.role }) },
    { signal: lifetime.signal },
  );
  return {
    programs,
    runProgram: programs.run,
    listPrograms: programs.list,
    inspectProgram: programs.inspect,
    stopProgram: programs.cancel,
    replayProgram: programs.replay,
    programMenu: programs.menu,
    chooseProgram: programs.select,
    programEvents: programs.deltas,
    ackProgramEvents: programs.ack,
    hello: connection.hello,
    get isOpen(): boolean {
      return connection.isOpen;
    },
    hasCapability(capability: string): boolean {
      return isCapabilityAdvertised(connection.hello.capabilities, capability);
    },
    ...verbsOf(connection),
    ...nameVerbsOf(connection),
    ...inboxStoreVerbsOf(connection),
    ...pipeControlVerbsOf(connection),
    ...submitDraftVerbsOf(connection),
    ...seatDoneVerbsOf(connection),
    ...signalLeaderVerbsOf(connection),
    ...subscribeEventsVerbsOf(connection),
    events(): AsyncGenerator<ClientEvent, void, void> {
      return connection.events();
    },
    get failure(): ClientFailure | undefined {
      return connection.failure;
    },
    pauseReads(): void {
      connection.pauseReads();
    },
    resumeReads(): void {
      connection.resumeReads();
    },
    close(): void {
      lifetime.abort();
      connection.close();
    },
  };
}

/** Whether the caller has aborted, read afresh each time, since an abort may come between two reads. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** The capability each optional field of a managed launch is behind, in the order a missing one is named. */
const LAUNCH_FIELDS = [
  { field: "group", capability: MANAGED_LAUNCH_GROUP_CAPABILITY },
  { field: "restore", capability: MANAGED_LAUNCH_RESTORE_CAPABILITY },
  { field: "scoped", capability: MANAGED_LAUNCH_SCOPED_CAPABILITY },
  { field: "takeOver", capability: MANAGED_LAUNCH_TAKEOVER_CAPABILITY },
] as const;

/** What the daemon has to offer for a managed request: its operation, and each field a launch carries. */
function capabilitiesOf(request: ManagedRequest): readonly string[] {
  const own = MANAGED_CAPABILITY[request.op];
  if (request.op !== "launch") {
    return [own];
  }
  const carried = LAUNCH_FIELDS.filter(({ field }) => request[field] !== undefined);
  return [own, ...carried.map(({ capability }) => capability)];
}

/** Managed operations never fall back to legacy start, sendMessage or an unregistered process. */
export function managed<R extends ManagedRequest>(
  client: Pick<SeatdClient, "hasCapability" | "call">,
  request: R,
): Promise<Result<ManagedReply<R["op"]>, ClientFailure>> {
  const missing = capabilitiesOf(request).find((capability) => !client.hasCapability(capability));
  if (missing !== undefined) {
    return Promise.resolve(err(unadvertisedFailure(missing)));
  }
  return client.call<ManagedReply<R["op"]>>("managedPipe", {
    args: request,
    read: (row: JsonValue) => {
      if (
        request.op === "launch" &&
        request.scoped === true &&
        !(isJsonObjectValue(row) && row.scoped === true)
      ) {
        return malformed("daemon did not confirm a scoped launch");
      }
      return readManagedReply<R["op"]>(request.op, row);
    },
  });
}

export type {
  AttachRequest,
  CallOptions,
  ClientEvent,
  DeclareRequest,
  GridRequest,
  LocalViewport,
  ResizeRequest,
  SeatdClient,
  SeatdClientOptions,
  SendMessageRequest,
  SpawnRequest,
  StartRequest,
  SubmissionReceipt,
  SubmitRequest,
  SubscribeOptions,
  WaitingCallConnection,
  WaitingCallRequest,
  WriteRequest,
} from "./seatd-client.types.ts";

/**
 * How long the connect and the daemon's answer to the token may take together. A daemon that accepts the
 * connection and never answers would otherwise hold every caller, `doctor` included, forever.
 */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * How long a verb's reply may take. The daemon ends an idle authenticated connection after this long, but
 * suspends that lease while the connection streams, so an attach would otherwise wait on a daemon that
 * stopped answering for as long as the terminal stayed open. The client holds every reply to the same
 * bound, so no call outlasts what the daemon would itself allow.
 */
export const REPLY_TIMEOUT_MS: number = AUTHENTICATED_IDLE_TIMEOUT_MS;

/**
 * Connects, sends the token, and returns the client once the daemon has answered with its hello.
 * A refused token comes back as a failure rather than a client that cannot be used. The whole
 * handshake is bounded: a daemon that does not answer in time is a transport failure, and the
 * connection is closed so its late answer is never read.
 */
export async function createSeatdClient(
  options: SeatdClientOptions,
): Promise<Result<SeatdClient, ClientFailure>> {
  const settings = {
    socketPath: options.socketPath,
    token: options.token,
    launcherKey: options.launcherKey,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    replyTimeoutMs: options.replyTimeoutMs ?? REPLY_TIMEOUT_MS,
  };
  const lifetime = new AbortController();
  const opened = await openSeatdConnection({ ...settings, onClosed: (): void => lifetime.abort() });
  if (!opened.ok) {
    return err(opened.error);
  }
  const connection = withWaitingConnections(opened.value, { ...settings, lifetime: lifetime.signal });
  return ok(clientOver(connection, { ...options, lifetime }));
}

/**
 * How much longer than a waiting verb's deadline and the daemon's grace its reply may take to arrive: the
 * daemon's own turn and the socket's.
 */
export const WAIT_REPLY_SLACK_MS = 5000;

/**
 * Sends one waiting verb on a connection of its own, and closes the connection once it is answered
 * (docs/agent-integration.md, Waiting verbs). Protocol 1 replies in request order with no request id, so a wait
 * on a shared connection would hold every later reply on it; on its own it holds nothing else. The verb
 * carries `timeoutMs`, and the reply may take that long, the daemon's grace and `WAIT_REPLY_SLACK_MS` more.
 * Aborting `signal` closes the connection, which the daemon reads as a dropped one and stops waiting, and
 * the call answers with a closed failure.
 */
export async function callWaiting<Value>(
  connection: WaitingCallConnection,
  request: WaitingCallRequest<Value>,
): Promise<Result<Value, ClientFailure>> {
  const aborted = closedFailure(`the ${request.verb} wait was aborted`);
  if (isAborted(request.signal)) {
    return err(aborted);
  }
  const opened = await openSeatdConnection({
    socketPath: connection.socketPath,
    token: connection.token,
    handshakeTimeoutMs: connection.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    replyTimeoutMs: request.timeoutMs + WAIT_ANSWER_GRACE_MS + (request.replySlackMs ?? WAIT_REPLY_SLACK_MS),
  });
  if (!opened.ok) {
    return err(opened.error);
  }
  const waiting = opened.value;
  const onAbort = (): void => {
    waiting.close();
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    // The abort may have come while the connection was opening.
    if (isAborted(request.signal)) {
      return err(aborted);
    }
    return await waiting.sendVerbReadBy(request.verb, {
      args: { ...request.args, [WAIT_TIMEOUT_ARGUMENT]: request.timeoutMs },
      read: request.read,
    });
  } finally {
    request.signal?.removeEventListener("abort", onAbort);
    waiting.close();
  }
}
