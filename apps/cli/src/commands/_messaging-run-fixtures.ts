import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { type Daemon, MESSAGE_ID, type Reaction, startDaemon } from "./_stand-in-messaging-daemon.ts";
import { deliveryStatusCommand, sendMessageCommand } from "./messaging.handler.ts";

/**
 * What the messaging commands' integration tests share: a real client over a real unix socket, the stand-in
 * daemon, and the command run against them. Integration tests run side by side, so every run starts its own
 * daemon and ends it itself.
 */

/** A seat or host token is 64 hex digits long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

function sink(): { readonly output: Output; readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const output: Output = {
    out: (line: string): void => {
      out.push(line);
    },
    err: (line: string): void => {
      err.push(line);
    },
  };
  return { out, err, output };
}

async function connectedClient(daemon: Daemon): Promise<SeatdClient> {
  const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
  if (!opened.ok) {
    throw new Error(`the client did not connect: ${opened.error.reason}`);
  }
  return opened.value;
}

interface SendRun {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

/** How the stand-in daemon meets the commands: what it does with each status read, and what it answers them with. */
interface DaemonKind {
  readonly reaction: Reaction;
  readonly statusAnswer?: JsonValue;
  readonly acceptedAnswer?: JsonValue;
}

/** What `sendMessage` exits with when the daemon cannot be reached or refuses, and when a wait is left unsettled. */
export const REFUSED_EXIT = 4;
export const UNSETTLED_EXIT = 5;

/** A run that waits for a verdict over a drop in the connection can take a while to give up. */
export const SLOW_TEST_TIMEOUT_MS = 10_000;

export const ACTUATED_RESULT: JsonObject = {
  messageId: MESSAGE_ID,
  sender: "host",
  recipient: "builder-a",
  text: "host: hello builder",
  normalizedHash: "abc123",
  idempotencyKey: null,
  state: "actuated",
  attempts: 1,
  failureReason: null,
  baselineBytes: null,
  priorMatches: 0,
  enqueuedAt: 1_760_700_000_000,
  updatedAt: 1_760_700_001_000,
  lastCheck: null,
  route: "terminal",
  failureKind: null,
  waitsFor: null,
};

export const ACTUATED_ROW: JsonValue = { ok: true, result: ACTUATED_RESULT };

/** The reason a refusal or a failure printed under --json, which is text whatever else the reply holds. */
export function reasonOf(reply: JsonObject): string {
  const { reason } = reply;
  if (typeof reason !== "string") {
    throw new Error(`the reply has no reason: ${JSON.stringify(reply)}`);
  }
  return reason;
}

export async function runSend(input: {
  readonly daemon: Daemon;
  readonly isJson: boolean;
  readonly text: CommandOf<"sendMessage">["text"];
  readonly isWait: boolean;
  readonly delivery?: "terminal";
  readonly stdin?: string;
}): Promise<SendRun> {
  const { daemon, isJson } = input;
  const client = await connectedClient(daemon);
  const written = sink();
  const context: CommandContext = {
    client,
    report: { command: "sendMessage", isJson, output: written.output, looks: PLAIN_LOOKS },
    environment: {
      env: {},
      cwd: "/",
      isStdinTty: false,
      output: written.output,
      readStdin: async () => input.stdin ?? "",
    },
  };
  let command: CommandOf<"sendMessage"> = {
    name: "sendMessage",
    seat: "builder-a",
    text: input.text,
    isWait: input.isWait,
    idempotencyKey: undefined,
  };
  if (input.delivery !== undefined) {
    command = { ...command, delivery: input.delivery };
  }
  try {
    const code = await sendMessageCommand(command, context);
    return { code, out: written.out, err: written.err };
  } finally {
    client.close();
  }
}

/** `deliveryStatus` for the stand-in's one message. */
export async function runDeliveryStatus(daemon: Daemon, isJson: boolean): Promise<SendRun> {
  const client = await connectedClient(daemon);
  const written = sink();
  const context: CommandContext = {
    client,
    report: { command: "deliveryStatus", isJson, output: written.output, looks: PLAIN_LOOKS },
    environment: {
      env: {},
      cwd: "/",
      isStdinTty: false,
      output: written.output,
      readStdin: async () => "",
    },
  };
  try {
    const code = await deliveryStatusCommand({ name: "deliveryStatus", messageId: MESSAGE_ID }, context);
    return { code, out: written.out, err: written.err };
  } finally {
    client.close();
  }
}

/** Starts a daemon of the scenario's kind for the body, and stops it whatever the body does. */
export async function withDaemon<Outcome>(
  scenario: DaemonKind,
  body: (daemon: Daemon) => Promise<Outcome>,
): Promise<Outcome> {
  const daemon = startDaemon({
    onStatusRead: scenario.reaction,
    statusAnswer: scenario.statusAnswer,
    acceptedAnswer: scenario.acceptedAnswer,
  });
  try {
    return await body(daemon);
  } finally {
    daemon.stop();
  }
}

export function runSendWait(scenario: DaemonKind, isJson: boolean): Promise<SendRun> {
  return withDaemon(scenario, (daemon) =>
    runSend({ daemon, isJson, text: { kind: "words", text: "hello builder" }, isWait: true }),
  );
}
