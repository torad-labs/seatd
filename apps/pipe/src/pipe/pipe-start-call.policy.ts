import { isJsonRecord, parseJsonRecordLine, recordField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { trimmed } from "./pipe-start-model.policy.ts";

/*
 * Reading a program's `ccd_session` calls off its output, and Claude Desktop's answers off its input, as the
 * launcher carries them (docs/architecture.md section 2.1): what a `start_session` call asks for, the line that answers
 * a refused call as Desktop answers a failed tool, and what an answer says was started or proposed.
 */

const STARTED_SESSION = /\bsession_id:\s*(?<id>local_[a-zA-Z0-9-]+)\b/u;
const PROPOSED_TASK = /\btask_id:\s*(?<id>task_[a-zA-Z0-9-]+)\b/u;
/** Arguments that send a start to a place this machine's launcher never runs in. */
const ELSEWHERE_FIELDS = ["host", "environment", "repository"] as const;
/** The initiation that only shows a card: the session starts later, when the card is started. */
const CARD_INITIATION = "own_initiative";
/** The initiation that asks the user on a card first, where the model is the user's to pick: left to Desktop. */
const OFFER_INITIATION = "offer";

/** One `tools/call` a program makes on a Desktop server. */
interface ToolCall {
  readonly requestId: string;
  readonly serverName: string;
  readonly tool: string;
  readonly args: JsonRecord;
  /** The whole line, parsed, which a changed call is written from again. */
  readonly frame: JsonRecord;
}

/** What a `start_session` call asks for, and which of Desktop's three ways of starting it takes. */
interface StartAsk {
  /** `direct` starts now, `proposal` shows a card, `offer` asks on one first, `proposalStart` starts a card by id. */
  readonly kind: "direct" | "proposal" | "offer" | "proposalStart";
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly title: string | undefined;
  readonly taskId: string | undefined;
  /** Whether the session runs on this machine, where its own launcher starts it. */
  readonly isLocal: boolean;
  /** Whether the session starts fresh: a fork takes the caller's model, by Desktop's own word. */
  readonly isFresh: boolean;
}

/** Desktop's answer to one of the program's tool calls. */
interface ToolAnswer {
  readonly requestId: string;
  readonly text: string;
  readonly isError: boolean;
}

/** The `tools/call` a program's output line carries for a Desktop server; nothing for any other line. */
function toolCallOf(line: string): ToolCall | undefined {
  const frame = parseJsonRecordLine(line);
  const request = recordField(frame, "request");
  const message = recordField(request, "message");
  const params = recordField(message, "params");
  const requestId = trimmed(frame, "request_id");
  const serverName = trimmed(request, "server_name");
  const tool = trimmed(params, "name");
  if (
    frame === undefined ||
    frame.type !== "control_request" ||
    request?.subtype !== "mcp_message" ||
    message?.method !== "tools/call" ||
    requestId === undefined ||
    serverName === undefined ||
    tool === undefined
  ) {
    return undefined;
  }
  return { requestId, serverName, tool, args: recordField(params, "arguments") ?? {}, frame };
}

/** The line that answers `call` to the program as Desktop answers a tool that failed, saying `text`. */
function toolErrorLineOf(call: ToolCall, text: string): string {
  const message = recordField(recordField(call.frame, "request"), "message");
  const reply = {
    jsonrpc: "2.0",
    id: message?.id ?? null,
    result: { isError: true, content: [{ type: "text", text }] },
  };
  const response = Object.fromEntries([
    ["subtype", "success"],
    ["request_id", call.requestId],
    ["response", Object.fromEntries([["mcp_response", reply]])],
  ]);
  return JSON.stringify({ type: "control_response", response });
}

/** `call` with `model` as the model it asks for, and nothing else changed. */
function withModelAsked(call: ToolCall, model: string): ToolCall {
  const request = recordField(call.frame, "request");
  const message = recordField(request, "message");
  const args = { ...call.args, model };
  const params = { ...recordField(message, "params"), arguments: args };
  const frame = { ...call.frame, request: { ...request, message: { ...message, params } } };
  return { ...call, args, frame };
}

/** What a `start_session` call's arguments ask for. */
function startAskOf(args: JsonRecord): StartAsk {
  const taskId = trimmed(args, "proposal_id");
  let kind: StartAsk["kind"] = "direct";
  if (taskId !== undefined) {
    kind = "proposalStart";
  } else if (args.initiation === CARD_INITIATION) {
    kind = "proposal";
  } else if (args.initiation === OFFER_INITIATION) {
    kind = "offer";
  }
  const isLocal =
    (args.target === undefined || args.target === "local") &&
    ELSEWHERE_FIELDS.every((field) => args[field] === undefined);
  return {
    kind,
    model: trimmed(args, "model"),
    effort: trimmed(args, "effort"),
    title: trimmed(args, "title"),
    taskId,
    isLocal,
    isFresh: args.context !== "fork",
  };
}

function replyOf(frame: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(recordField(recordField(frame, "response"), "response"), "mcp_response");
}

function textBlocksOf(reply: JsonRecord | undefined): readonly unknown[] {
  const content = recordField(reply, "result")?.content;
  if (Array.isArray(content)) {
    return content;
  }
  return [];
}

/** What a tool call's reply says: its first text, or its JSON-RPC error's message, and whether it is a failure. */
function answerOfReply(reply: JsonRecord | undefined): { readonly text: string; readonly isError: boolean } {
  const said = textBlocksOf(reply)
    .filter(isJsonRecord)
    .map((block) => trimmed(block, "text") ?? "")
    .find((text) => text.length > 0);
  const isError =
    reply === undefined || reply.error !== undefined || recordField(reply, "result")?.isError === true;
  return { text: said ?? trimmed(recordField(reply, "error"), "message") ?? "", isError };
}

/** Desktop's answer to a tool call, when `line` is one; nothing for any other line. */
function toolAnswerOf(line: string): ToolAnswer | undefined {
  const frame = parseJsonRecordLine(line);
  const requestId = trimmed(recordField(frame, "response"), "request_id");
  if (frame?.type !== "control_response" || requestId === undefined) {
    return undefined;
  }
  return { requestId, ...answerOfReply(replyOf(frame)) };
}

/** The answer's line again with `note` added to what it says. A line that says nothing in text is left as it is. */
function withAnswerNote(line: string, note: string): string {
  const frame = parseJsonRecordLine(line);
  const outer = recordField(frame, "response");
  const inner = recordField(outer, "response");
  const reply = replyOf(frame);
  const result = recordField(reply, "result");
  let hasAdded = false;
  const content = textBlocksOf(reply).map((block) => {
    if (hasAdded || !isJsonRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      return block;
    }
    hasAdded = true;
    return { ...block, text: `${block.text} ${note}` };
  });
  if (!hasAdded) {
    return line;
  }
  const noted = Object.fromEntries([["mcp_response", { ...reply, result: { ...result, content } }]]);
  return JSON.stringify({ ...frame, response: { ...outer, response: { ...inner, ...noted } } });
}

/** The effort one of Desktop's control lines sets on the program it is written to; nothing for any other line. */
function effortOfControlLine(line: string): string | undefined {
  if (!line.includes("apply_flag_settings")) {
    return undefined;
  }
  const request = recordField(parseJsonRecordLine(line), "request");
  if (request?.subtype !== "apply_flag_settings") {
    return undefined;
  }
  return trimmed(recordField(request, "settings"), "effortLevel");
}

/**
 * Whether Desktop's answer to an offer says the user took it, so its session is opening or runs: Desktop words
 * every such answer with the user's choice of a new session.
 */
function isOfferTaken(text: string): boolean {
  return text.includes('The user chose "New session"') && !text.includes("could not be started");
}

/** The session a `start_session` answer says it started. */
function startedSessionOf(text: string): string | undefined {
  return STARTED_SESSION.exec(text)?.groups?.id;
}

/** The card a `start_session` answer says it proposed. */
function proposedTaskOf(text: string): string | undefined {
  return PROPOSED_TASK.exec(text)?.groups?.id;
}

export type { StartAsk, ToolAnswer, ToolCall };
export {
  answerOfReply,
  effortOfControlLine,
  isOfferTaken,
  proposedTaskOf,
  startAskOf,
  startedSessionOf,
  toolAnswerOf,
  toolCallOf,
  toolErrorLineOf,
  withAnswerNote,
  withModelAsked,
};
