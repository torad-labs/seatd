import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { answerTo, type CardChoice, changeCardOf, pickOn } from "./check-card.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The tool the check, standing in for Desktop, serves itself, and Desktop's rule for it. Desktop registers a PreToolUse
 * hook in its `initialize`, and notes there, under the call's tool-use id, that a call of its `start_session` may go
 * ahead. Its server then takes only a call that carries an id so noted, once, and refuses any other in the words here.
 * In bypass mode, which the check runs in, the hook answers nothing more and is the only place that note is made: a
 * permission request is answered with a bare allow, which notes nothing. No session is started: the answer says one was.
 * The card of a change that waits for the agent's work is the person's to answer, and is answered as the scenario's
 * person does, or left open (`check-card.policy.ts`).
 */

const SERVER = "ccd_session";
const TOOL = "start_session";
/** The hook's matcher, as Desktop registers it. */
const HOOK_MATCHER = "mcp__ccd_session__start_session|mcp__ccd_session__hand_off_to_session|^Workflow$";
/** Where a call names the tool use it is, in its `_meta`. */
const TOOL_USE_ID = "claudecode/toolUseId";
const STARTED = "Started the session (session_id: local_1). It runs on its own.";
const REFUSED =
  "The app did not get the user's approval for this place (its approval step did not run for this call). Nothing started; call start_session once more, and if it fails again tell the user.";

const INITIALIZE_RESULT: JsonRecord = {
  protocolVersion: "2024-11-05",
  capabilities: { tools: {} },
  serverInfo: { name: SERVER, version: "1" },
};
const TOOLS_LIST_RESULT: JsonRecord = {
  tools: [
    {
      name: TOOL,
      description: "Starts another session, which works on its own in the folder `cwd` names.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          prompt: { type: "string", description: "What the session is asked to do." },
          cwd: { type: "string", description: "The folder the session works in." },
          initiation: { type: "string", enum: ["user_asked"] },
        },
        required: ["title", "prompt", "cwd", "initiation"],
      },
    },
  ],
};

/** The request Desktop opens a session with: its hook, and the server it serves. */
const DESKTOP_INITIALIZE: JsonRecord = {
  subtype: "initialize",
  hooks: wireObject([["PreToolUse", [{ matcher: HOOK_MATCHER, hookCallbackIds: ["hook_0"] }]]]),
  sdkMcpServers: [SERVER],
  sdkMcpServerManifests: wireObject([
    [SERVER, { initializeResult: INITIALIZE_RESULT, toolsListResult: TOOLS_LIST_RESULT }],
  ]),
};

/** A call of `start_session` as it reached Desktop. */
interface StartCall {
  readonly requestId: string | undefined;
  readonly toolUseId: string | undefined;
}

function requestsOf(seen: readonly Observation[], subtype: string): readonly Observation[] {
  return seen.filter(
    ({ source, record }) =>
      source === "desktopOut" && stringField(recordField(record, "request"), "subtype") === subtype,
  );
}

/** Every call of `start_session` that reached Desktop. */
function startCallsOf(seen: readonly Observation[]): readonly StartCall[] {
  return requestsOf(seen, "mcp_message").flatMap(({ record }) => {
    const message = recordField(recordField(record, "request"), "message");
    const params = recordField(message, "params");
    if (message?.method !== "tools/call" || params?.name !== TOOL) {
      return [];
    }
    const toolUseId = stringField(recordField(params, "_meta"), TOOL_USE_ID);
    return [{ requestId: stringField(record, "request_id"), toolUseId }];
  });
}

/** The tool-use id of every call Desktop's hook was asked about. */
function hookedIdsOf(seen: readonly Observation[]): readonly (string | undefined)[] {
  return requestsOf(seen, "hook_callback").map(({ record }) =>
    stringField(recordField(record, "request"), "tool_use_id"),
  );
}

/** Desktop's result of the last call seen: refused unless the hook noted its id, and no call before used that note. */
function startResultOf(seen: readonly Observation[]): JsonRecord {
  const calls = startCallsOf(seen);
  const id = calls.at(-1)?.toolUseId;
  const noted = hookedIdsOf(seen).filter((hooked) => hooked !== undefined && hooked === id).length;
  const taken = calls.filter((call) => call.toolUseId === id).length;
  if (taken > noted) {
    return { content: [{ type: "text", text: REFUSED }], isError: true };
  }
  return { content: [{ type: "text", text: STARTED }] };
}

function serverResultOf(seen: readonly Observation[], method: string | undefined): JsonRecord {
  if (method === "initialize") {
    return INITIALIZE_RESULT;
  }
  if (method === "tools/list") {
    return TOOLS_LIST_RESULT;
  }
  if (method === "tools/call") {
    return startResultOf(seen);
  }
  return {};
}

/** A request the translator makes of Desktop, and what the person does with the card of a change that waits. */
interface Asked {
  readonly record: JsonRecord;
  /** Their choice on the card written for a message held behind the change; with none, they wait. */
  readonly choice: CardChoice | undefined;
}

/**
 * Desktop's answer to a request the translator makes of it, as Desktop gives it in bypass mode; nothing for a card the
 * person leaves open. `seen` is the timeline up to that request, the request included.
 */
function desktopAnswerOf(seen: readonly Observation[], { record, choice }: Asked): JsonRecord | undefined {
  const request = recordField(record, "request");
  const subtype = stringField(request, "subtype");
  const card = changeCardOf(record);
  if (card !== undefined) {
    const label = pickOn(card, choice);
    if (label === undefined) {
      return undefined;
    }
    return answerTo(record, label);
  }
  let response: JsonRecord = {};
  if (subtype === "can_use_tool") {
    response = { behavior: "allow", updatedInput: recordField(request, "input") ?? {} };
  } else if (subtype === "mcp_message") {
    const message = recordField(request, "message");
    const result = serverResultOf(seen, stringField(message, "method"));
    response = wireObject([
      [
        "mcp_response",
        wireObject([
          ["jsonrpc", "2.0"],
          ["id", message?.id],
          ["result", result],
        ]),
      ],
    ]);
  }
  return {
    type: "control_response",
    response: { subtype: "success", ...wireObject([["request_id", record.request_id ?? null]]), response },
  };
}

export type { StartCall };
export { DESKTOP_INITIALIZE, desktopAnswerOf, hookedIdsOf, startCallsOf, TOOL as START_TOOL };
