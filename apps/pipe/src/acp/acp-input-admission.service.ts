import { IDENTIFY_INPUT } from "../translator-admission.policy.ts";
import type { JsonRecord } from "./acp.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";
import type { InteractionTrace } from "./acp-interaction.service.ts";
import type { InputOrigin } from "./acp-interaction.types.ts";
import { readJsonRecordLine, recordField, stringField } from "./acp-json.policy.ts";
import { isSettingsChange } from "./acp-request-decisions.policy.ts";
import { queuedOriginOf } from "./acp-typed-turn.policy.ts";

/** The user lines this translator gave an id of its own, as they named none. */
const mintedInputs = new WeakSet<JsonRecord>();

// Replies follow the unique internal action. Stop diagnostics and settings repeats
// refer to the original Desktop request, before the translator assigned that action.
const desktopRequests = new WeakMap<JsonRecord, JsonRecord>();

function diagnosticIdOf(request: JsonRecord, action: string): string {
  return stringField(desktopRequests.get(request), "request_id") ?? action;
}

/** Match the whole write, including fields the translator does not pass on to agy. */
function controlKeyOf(requestId: string, request: JsonRecord): string {
  const sent = recordField(desktopRequests.get(request), "request") ?? request;
  return JSON.stringify([diagnosticIdOf(request, requestId), sent]);
}

interface StdinOwner {
  identifyNext?: string | undefined;
  readonly deps: { uuid(): string; writeLine(frame: JsonRecord): void };
}

/** Only the next physical stdin line can own this receipt, never an inbox arrival or a reordered runner action. */
function translatorInput(state: StdinOwner, rawLine: string, malformed?: () => void): JsonRecord | undefined {
  const id = state.identifyNext;
  state.identifyNext = undefined;
  const line = readJsonRecordLine(rawLine, malformed);
  if (line?.type === IDENTIFY_INPUT) {
    state.identifyNext = stringField(line, "id");
    return undefined;
  }
  if (id !== undefined && line?.type === "user") {
    const uuid = stringField(line, "uuid") ?? state.deps.uuid();
    state.deps.writeLine(controlOk(id, { uuid }));
    const identified = { ...line, uuid };
    if (stringField(line, "uuid") === undefined) {
      mintedInputs.add(identified);
    }
    return identified;
  }
  return line;
}

/** The record's action id names even an anonymous line. Keep the physical sender's identity over that conversion. */
function fromClient(state: StdinOwner, raw: string, original?: JsonRecord): JsonRecord | undefined {
  const line = translatorInput(state, raw);
  if (
    line?.type === "user" &&
    original?.type === "user" &&
    (mintedInputs.has(original) || stringField(original, "uuid") === undefined)
  ) {
    mintedInputs.add(line);
  }
  if (line?.type === "control_request" && original?.type === "control_request") {
    const request = recordField(line, "request");
    if (request !== undefined && (request.subtype === "stop_task" || isSettingsChange(request))) {
      desktopRequests.set(request, original);
    }
  }
  return line;
}

/** Who sent a message: a peer's socket, an agent through the `seatd` inbox, or the person in Desktop. */
function inputOriginOf(line: JsonRecord, isPeer: boolean): InputOrigin {
  if (isPeer || queuedOriginOf(line)?.kind === "peer") {
    return "peer";
  }
  if (line.seatdInbox === true) {
    return "inbox";
  }
  return "desktop";
}

/**
 * Tells the trace the session took the message `uuid` in. It is anonymous when its line named no id, so this session
 * gave it one: here, or as it was read (`translatorInput`).
 */
function admitToTrace(
  trace: InteractionTrace,
  line: JsonRecord,
  admitted: { readonly uuid: string; readonly isPeer: boolean },
): void {
  trace.admit(admitted.uuid, {
    origin: inputOriginOf(line, admitted.isPeer),
    isAnonymous: stringField(line, "uuid") === undefined || mintedInputs.has(line),
  });
}

/** Read and dispatch each physical line before fetching the next. No second input queue can reorder Send Now. */
async function readAcpInput(
  state: { readonly isClosed: boolean },
  inputLines: AsyncIterable<string>,
  accept: (line: string) => void,
): Promise<void> {
  for await (const rawLine of inputLines) {
    if (state.isClosed) {
      return;
    }
    accept(rawLine);
  }
}

export { admitToTrace, controlKeyOf, diagnosticIdOf, fromClient, readAcpInput, translatorInput };
