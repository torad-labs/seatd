import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { permissionInputKey } from "./acp-card-decision.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import type { PromptOpenedFact } from "./acp-interaction.types.ts";
import { drawnCallOf } from "./acp-interaction-calls.policy.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { askedLineOf, recordActionOf } from "./acp-record-actions.policy.ts";
import { createDisplayReader } from "./acp-record-display.policy.ts";

/*
 * The session as an adapter runs it (`--agy-wire=record`, `drivers/agy`): each line it writes is a fact of the
 * interaction trace, or the answer to an action by the action's id, and each line it reads is an action. The session
 * itself is the one Desktop gets, asked the same way. Turns and permissions come only from the interaction trace.
 * Display-only notices and the session's own SDK exchanges have a separate, narrow vocabulary.
 */

type Edges = Pick<AcpSessionDeps, "writeLine" | "observeInteraction" | "log">;

interface RecordWire<Deps extends Edges> {
  readonly deps: Deps;
  /** The adapter's lines as the session's own. */
  lineOf(text: string): string | undefined;
  read(lines: AsyncIterable<string>): AsyncIterable<string>;
}

function answerLine(action: string, refusal: string | undefined, response?: JsonRecord): JsonRecord {
  let status = "done";
  if (refusal !== undefined) {
    status = "refused";
  }
  return wireObject([
    ["kind", "answer"],
    ["action", action],
    ["status", status],
    ["detail", refusal],
    ["result", recordField(response, "response")],
    ["code", stringField(response, "error_code")],
  ]);
}

/** The client's answer to a call of a tool it serves, or of a hook it registered. */
type SdkReply = "reply_mcp" | "reply_hook";

function hookCallLine(id: string, request: JsonRecord): JsonRecord {
  return wireObject([
    ["kind", "hookCall"],
    ["id", id],
    ["callback", request.callback_id],
    ["call", request.tool_use_id],
    ["input", request.input],
  ]);
}

/** SDK exchanges are scoped to the requests the session made. No client-supplied frame is dispatched. */
function displays(write: Edges["writeLine"]): {
  present(line: JsonRecord): void;
  reply(name: SdkReply, payload: JsonRecord): string | undefined;
} {
  const displayOf = createDisplayReader();
  const mcp = new Set<string>();
  const hooks = new Set<string>();
  /** Whether `id` was a call the client had not answered, which it is now told to drop. */
  function isCancelled(id: string): boolean {
    if (mcp.delete(id)) {
      write({ kind: "mcpCancelled", id });
      return true;
    }
    if (hooks.delete(id)) {
      write({ kind: "hookCancelled", id });
      return true;
    }
    return false;
  }
  function present(line: JsonRecord): void {
    const request = recordField(line, "request");
    const id = stringField(line, "request_id");
    if (line.type === "control_request" && request?.subtype === "mcp_message" && id !== undefined) {
      const server = stringField(request, "server_name");
      const message = recordField(request, "message");
      if (server !== undefined && message !== undefined) {
        mcp.add(id);
        write({ kind: "mcpCall", id, server, message });
      }
      return;
    }
    if (line.type === "control_request" && request?.subtype === "hook_callback" && id !== undefined) {
      hooks.add(id);
      write(hookCallLine(id, request));
      return;
    }
    if (line.type === "control_cancel_request" && id !== undefined && isCancelled(id)) {
      return;
    }
    const display = displayOf(line);
    if (display !== undefined) {
      write(display);
    }
  }

  function reply(name: SdkReply, payload: JsonRecord): string | undefined {
    const id = stringField(payload, "id");
    let asked = mcp;
    if (name === "reply_hook") {
      asked = hooks;
    }
    if (id === undefined || !asked.delete(id)) {
      return undefined;
    }
    const result = recordField(payload, "result");
    if (result === undefined) {
      return JSON.stringify(controlError(id, stringField(payload, "error") ?? "Desktop did not answer"));
    }
    if (name === "reply_hook") {
      return JSON.stringify(controlOk(id, result));
    }
    return JSON.stringify(controlOk(id, wireObject([["mcp_response", result]])));
  }
  return { present, reply };
}

/** Only the matching drawing can supply a prompt's policy labels, never its identity, input or decision. */
function cardLabels(card: PromptOpenedFact, line: JsonRecord): JsonRecord {
  const request = recordField(line, "request");
  const input = recordField(request, "input");
  if (
    line.type !== "control_request" ||
    line.request_id !== card.prompt ||
    request?.subtype !== "can_use_tool" ||
    request.tool_name !== card.tool ||
    request.tool_use_id !== drawnCallOf(card.call) ||
    input === undefined ||
    permissionInputKey(input) !== permissionInputKey(card.input)
  ) {
    return {};
  }
  let hookReason: string | undefined;
  if (request.decision_reason_type === "hook") {
    hookReason = stringField(request, "decision_reason");
  }
  return {
    policy: wireObject([
      ["hookReason", hookReason],
      ["isRuleAsk", request.decision_reason_type === "rule"],
      ["server", recordField(request, "mcp_server")],
      ["isAskOnly", request.server_policy_ask_only],
      ["cause", stringField(request, "ask_only_false_cause")],
    ]),
  };
}

/** The session opens a permission and immediately draws it. Hold at most that one fact for its labels. */
function recordedCards(write: Edges["writeLine"]): {
  fact(value: SessionFact): void;
  drawn(line: JsonRecord): void;
} {
  let pending: PromptOpenedFact | undefined;
  function drawn(line: JsonRecord): void {
    if (pending !== undefined && (line.type !== "system" || line.subtype !== "session_state_changed")) {
      const card = pending;
      pending = undefined;
      write({ ...wireObject(Object.entries(card)), ...cardLabels(card, line) });
    }
  }
  function fact(value: SessionFact): void {
    drawn({});
    if (value.kind === "prompt" && value.status === "opened" && value.ask === "permission") {
      pending = value;
      return;
    }
    write(wireObject(Object.entries(value)));
  }
  return { fact, drawn };
}

function recordWireOf<Deps extends Edges>(deps: Deps): RecordWire<Deps> {
  /** The actions the session has been asked and has not answered. */
  const asked = new Set<string>();
  const write = (line: JsonRecord): void => deps.writeLine(line);
  const { present, reply } = displays(write);
  const cards = recordedCards(write);

  function answered(line: JsonRecord): void {
    cards.drawn(line);
    if (line.type !== "control_response") {
      present(line);
      return;
    }
    const response = recordField(line, "response");
    const id = stringField(response, "request_id") ?? "";
    if (!asked.delete(id)) {
      return;
    }
    let refusal: string | undefined;
    if (stringField(response, "subtype") !== "success") {
      refusal = stringField(response, "error") ?? "the session refused it";
    }
    write(answerLine(id, refusal, response));
  }

  function lineOf(text: string): string | undefined {
    const record = parseJsonRecordLine(text);
    const action = recordActionOf(record ?? {});
    if (action === undefined) {
      if (text.trim().length > 0) {
        deps.log("seatd-pipe: a line that is no action was not read");
      }
      return undefined;
    }
    if (action.name === "reply_mcp" || action.name === "reply_hook") {
      return reply(action.name, action.payload);
    }
    const line = askedLineOf(action);
    if (line === undefined) {
      write(answerLine(action.id, `${action.name} is not something this session can be asked`));
      return undefined;
    }
    if (line.isAnswered) {
      asked.add(action.id);
    }
    return JSON.stringify(line.line);
  }

  async function* read(lines: AsyncIterable<string>): AsyncIterable<string> {
    for await (const text of lines) {
      const line = lineOf(text);
      if (line !== undefined) {
        yield line;
      }
    }
  }

  const observe = (fact: SessionFact): void => {
    deps.observeInteraction?.(fact);
    cards.fact(fact);
  };
  return { deps: { ...deps, writeLine: answered, observeInteraction: observe }, read, lineOf };
}

export { recordWireOf };
