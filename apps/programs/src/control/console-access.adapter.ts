import { chooseTokenSource } from "@seatd/client/fleet-root";
import { connectPrograms } from "@seatd/client/program-client";
import type { ProgramClient, ProgramJsonValue } from "@seatd/client/program-types";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { readWhoamiResult } from "@seatd/protocol/verb-whoami";
import { verifyRoot } from "../adapters/host-files/program-files.adapter.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import { credential } from "./authority.adapter.ts";

const OWNER = "Open the console from the owner's login session with a running seatd daemon.";
const SELECT_FIELDS = 3;
const SELECTION_FIELDS = 5;

interface ConsoleAccess {
  readonly root: string;
  readonly host: ProgramClient;
  readonly policy: ProgramClient;
}

async function consoleAccess(args: readonly string[]): Promise<ConsoleAccess> {
  const [path, role] = args;
  if (!path?.startsWith("/") || args.length > 2) {
    throw new Error("Usage: bun run apps/programs/src/console.ts /absolute/ROOT [ROLE]");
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
  const live = await createSeatdClient({ socketPath, token: proof.token });
  if (!live.ok) {
    throw new Error(OWNER);
  }
  try {
    const caller = await live.value.call("whoami", { args: { kind: true }, read: readWhoamiResult });
    if (!caller.ok || caller.value.kind !== "host") {
      throw new Error(OWNER);
    }
  } finally {
    live.value.close();
  }
  const host = connectPrograms(socketPath, proof);
  if (role === undefined) {
    return { root, host, policy: host };
  }
  const policy = connectPrograms(socketPath, await credential(root, role));
  return { root, host, policy };
}

type Action =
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
  if (action !== "select" || size !== SELECT_FIELDS || !isJsonObjectValue(selection)) {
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

async function perform(access: ConsoleAccess, request: Action): Promise<JsonObject> {
  const { id } = request;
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
