import { chooseTokenSource } from "@seatd/client/fleet-root";
import { connectPrograms } from "@seatd/client/program-client";
import { ProgramClientError } from "@seatd/client/program-exchange";
import type { ProgramClient, ProgramJsonValue } from "@seatd/client/program-types";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { isSeatEpisodeId } from "@seatd/protocol/seat-episode-id";
import { readWhoamiResult } from "@seatd/protocol/verb-whoami";
import { verifyRoot } from "../adapters/host-files/program-files.adapter.ts";
import { consoleTargets } from "../adapters/sqlite/console-targets.sqlite.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import { credential } from "./authority.adapter.ts";

const OWNER = "Open the console from the owner's login session with a running seatd daemon.";
const SELECT_FIELDS = 3;
const SELECTION_FIELDS = 5;

type Operation<T> = (client: SeatdClient) => Promise<T>;

async function withHost<T>(socketPath: string, token: string, operation: Operation<T>): Promise<T> {
  const live = await createSeatdClient({ socketPath, token });
  if (!live.ok) {
    throw new Error(OWNER);
  }
  try {
    const caller = await live.value.call("whoami", { args: { kind: true }, read: readWhoamiResult });
    if (!caller.ok || caller.value.kind !== "host") {
      throw new Error(OWNER);
    }
    return await operation(live.value);
  } finally {
    live.value.close();
  }
}

interface ConsoleAccess {
  asHost<T>(operation: Operation<T>): Promise<T>;
  readonly root: string;
  readonly host: ProgramClient;
  readonly policy: ProgramClient;
}

async function consoleAccess(args: readonly string[]): Promise<ConsoleAccess> {
  const [path, role] = args;
  if (!path?.startsWith("/") || args.length > 2) {
    throw new Error("Usage: seatd console [--root DIR] [--role ROLE] (DIR must be absolute)");
  }
  const found = await resolveRuntimeRoot({ rootFlag: path, env: Bun.env });
  if (!found.ok) {
    throw new Error(OWNER);
  }
  const root = verifyRoot(found.value);
  const source = chooseTokenSource({ root, env: Bun.env, mode: "attach" });
  if (!source.ok || source.value.kind !== "hostFile") {
    throw new Error(OWNER);
  }
  const proof = await credential(root);
  const socketPath = programAddress(root);

  const asHost = <T>(operation: Operation<T>): Promise<T> => withHost(socketPath, proof.token, operation);
  await asHost(() => Promise.resolve());
  const host = connectPrograms(socketPath, proof);
  if (role === undefined) {
    return { root, host, asHost, policy: host };
  }
  const policy = connectPrograms(socketPath, await credential(root, role));
  return { root, host, asHost, policy };
}

const resolveFields = 5;
const sendFields = 5;

type TargetAction =
  | { action: "targets"; id: string }
  | { action: "resolve"; id: string; port: string; epoch: number; occurrence: number; payload: JsonObject }
  | { action: "send"; id: string; name: string; episode: string; text: string };

function targetAction(body: JsonObject, id: string, size: number): TargetAction | null {
  const { action, name, episode, text, port, epoch, occurrence = 1, payload } = body;
  if (action === "targets" && size === 2) {
    return { action, id };
  }
  if (
    action === "send" &&
    size === sendFields &&
    typeof name === "string" &&
    name.trim().length > 0 &&
    isSeatEpisodeId(episode) &&
    typeof text === "string" &&
    text.trim().length > 0
  ) {
    return { action, id, name, episode, text };
  }
  if (
    action === "resolve" &&
    size === resolveFields + Number(Object.hasOwn(body, "occurrence")) &&
    typeof port === "string" &&
    port.trim().length > 0 &&
    typeof epoch === "number" &&
    Number.isSafeInteger(epoch) &&
    epoch >= 0 &&
    typeof occurrence === "number" &&
    Number.isSafeInteger(occurrence) &&
    occurrence > 0 &&
    isJsonObjectValue(payload)
  ) {
    return { action, id, port, epoch, occurrence, payload };
  }
  return null;
}

type Action =
  | TargetAction
  | { action: "menu" | "cancel"; id: string }
  | { action: "select"; id: string; selection: JsonObject };

function consoleAction(body: JsonValue): Action | null {
  if (!isJsonObjectValue(body) || typeof body.id !== "string" || body.id.trim().length === 0) {
    return null;
  }
  const { action, id, selection } = body;
  const size = Object.keys(body).length;
  if ((action === "menu" || action === "cancel") && size === 2) {
    return { action, id };
  }
  if (action !== "select") {
    return targetAction(body, id, size);
  }
  if (size !== SELECT_FIELDS || !isJsonObjectValue(selection)) {
    return null;
  }
  if (
    Object.keys(selection).length !== SELECTION_FIELDS ||
    selection.run !== id ||
    typeof selection.decision !== "string" ||
    typeof selection.checkpoint !== "string" ||
    typeof selection.option !== "string" ||
    !Number.isSafeInteger(selection.revision)
  ) {
    return null;
  }
  return { action, id, selection };
}

// Program replies come from decoded JSON frames, not optional client request fields.
function isReply(value: ProgramJsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refused(): never {
  throw new ProgramClientError("refused", "Refresh the run to see its available targets.");
}

interface Seat {
  name: string;
  episode: string;
}

async function running(client: SeatdClient, { name, episode }: Seat): Promise<boolean> {
  const result = await client.result({ seat: name });
  return (
    result.ok &&
    result.value.state === "running" &&
    result.value.seat === name &&
    result.value.episode === episode
  );
}

async function listTargets(access: ConsoleAccess, id: string): Promise<JsonObject> {
  const current = consoleTargets(access.root, id);
  const callbacks = current.callbacks.map(({ port, epoch, occurrence, deadline }) => ({
    port,
    epoch,
    occurrence,
    deadline,
  }));
  const seats: JsonObject[] = [];
  if (current.seats.length > 0) {
    await access.asHost(async (client) => {
      const live = await Promise.all(current.seats.map((seat) => running(client, seat)));
      for (const [index, seat] of current.seats.entries()) {
        if (live[index] === true) {
          seats.push({ name: seat.name, episode: seat.episode });
        }
      }
    });
  }
  return { callbacks, seats };
}

async function performTarget(access: ConsoleAccess, request: TargetAction): Promise<JsonObject> {
  const { id } = request;
  if (request.action === "targets") {
    return listTargets(access, id);
  }
  if (request.action === "resolve") {
    const { port, epoch, occurrence, payload } = request;
    const callback = consoleTargets(access.root, id).callbacks.find(
      (entry) => entry.port === port && entry.epoch === epoch && entry.occurrence === occurrence,
    );
    if (!callback) {
      refused();
    }
    await access.host.awakeable({ id, awakeableId: callback.token, payload });
    return { accepted: true };
  }
  const { name, episode, text } = request;
  return access.asHost(async (client): Promise<JsonObject> => {
    const owns = (): boolean =>
      consoleTargets(access.root, id).seats.some((seat) => seat.name === name && seat.episode === episode);
    if (!owns()) {
      refused();
    }
    if (!((await running(client, request)) && owns())) {
      refused();
    }
    // Address the outbox by episode, not name: a replacement between
    // the liveness read and delivery must never inherit this message.
    const sent = await client.sendMessage({ seat: episode, text });
    if (!sent.ok) {
      refused();
    }
    return { accepted: true, messageId: sent.value.messageId, state: sent.value.state };
  });
}

async function perform(access: ConsoleAccess, request: Action): Promise<JsonObject> {
  const { id } = request;
  if (request.action === "targets" || request.action === "resolve" || request.action === "send") {
    return performTarget(access, request);
  }
  if (request.action === "cancel") {
    await access.host.cancel({ id });
    return { accepted: true };
  }
  let reply: ProgramJsonValue;
  if (request.action === "select") {
    reply = await access.policy.select({ id, selection: request.selection });
  } else {
    reply = await access.policy.menu({ id });
  }
  if (!isReply(reply)) {
    throw new Error("Expected a program action response object.");
  }
  return reply;
}

export { consoleAccess, consoleAction, perform };
