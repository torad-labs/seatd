import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";

import type { JsonRecord } from "../acp/acp-json.types.ts";
import { isForeignLine } from "../acp/acp-user-author.policy.ts";

import type { Command } from "../stream/operation.types.ts";
import type { SentFile, SentInput } from "../stream/operation-intents.types.ts";

const CALLBACK_TIMEOUT = /^(?:timeout|timed out|ETIMEDOUT)$/iu;
/** The end of a file's name, from what Desktop says the file is: `image/png`, `application/pdf`. */
const FILE_KIND = /\/(?<kind>[a-z0-9]{1,8})$/u;

interface Content {
  readonly parts: string[];
  readonly files: SentFile[];
}
/** Adds one block of a message, or says that it is none a person's message has. */
function addBlock(content: Content, block: unknown): boolean {
  if (!isJsonRecord(block)) {
    return false;
  }
  const source = recordField(block, "source");
  const body = stringField(source, "data");
  if (block.type === "text" && typeof block.text === "string") {
    content.parts.push(block.text);
    return true;
  }
  if (block.type !== "image" && block.type !== "document") {
    return false;
  }
  const link = stringField(source, "url");
  if (source?.type === "base64" && body !== undefined) {
    const extension = FILE_KIND.exec(stringField(source, "media_type") ?? "")?.groups?.kind ?? "file";
    content.files.push({ extension, base64: body });
    return true;
  }
  const text = body ?? link;
  if (text === undefined) {
    return false;
  }
  content.parts.push(text);
  return true;
}
function contentOf(message: JsonRecord | undefined): Content {
  const raw = stringField(message, "content");
  if (raw !== undefined) {
    return { parts: [raw], files: [] };
  }
  const content: Content = { parts: [], files: [] };
  if (arrayField(message, "content").every((block) => addBlock(content, block))) {
    return content;
  }
  return { parts: [], files: [] };
}
function user(frame: JsonRecord): Command {
  const id = stringField(frame, "uuid") ?? "";
  const message = recordField(frame, "message");
  const { parts, files } = contentOf(message);
  if (
    id.length === 0 ||
    message?.role !== "user" ||
    (frame.send_now !== undefined && typeof frame.send_now !== "boolean") ||
    !(files.length > 0 || parts.some((text) => text.trim())) ||
    (frame.parent_tool_use_id !== null && frame.parent_tool_use_id !== undefined)
  ) {
    return { kind: "invalid", id, isInput: true };
  }
  const sent = {
    id,
    parts,
    ...(files.length > 0 && { files }),
    ...(isForeignLine(frame) && { isForeign: true }),
  };
  return directed(frame, id, userPriority(frame, sent));
}
function directed(frame: JsonRecord, id: string, command: Command): Command {
  const origin = recordField(frame, "origin");
  if (origin?.kind === "peer" || origin?.kind === "auto-continuation") {
    // A directed notice is never a fragment of a person's Send Now batch. Who sent it is the sender's to say: seatd's
    // daemon names the process it verified, and no address. Desktop marks it next when the receiving window is busy.
    if (origin.kind === "peer" && command.kind === "defer" && command.priority === "next") {
      return { ...command, origin: "peer" };
    }
    if (command.kind !== "submit") {
      return { kind: "unmapped", name: "directed-priority", id, isInput: true };
    }
    return { ...command, origin: origin.kind };
  }
  return command;
}
function userPriority(frame: JsonRecord, sent: SentInput & { readonly id: string }): Command {
  const { id } = sent;
  if (frame.send_now === true && frame.priority === "later") {
    return { kind: "unmapped", name: "user-options", id, isInput: true };
  }
  if (frame.priority === "later" || (frame.priority === "next" && frame.send_now !== true)) {
    return { kind: "defer", ...sent, priority: frame.priority, isInput: true };
  }
  if (
    frame.priority !== undefined &&
    frame.priority !== "now" &&
    frame.priority !== "next" &&
    frame.priority !== "default"
  ) {
    return { kind: "invalid", id, isInput: true };
  }
  if (frame.send_now === true || frame.priority === "now") {
    return { kind: "steer", ...sent };
  }
  return { kind: "submit", ...sent };
}

function callbackError(id: string, response: JsonRecord): Command {
  const error = stringField(response, "error")?.trim();
  let selectedError: "timeout" | "callback";
  if (error && CALLBACK_TIMEOUT.test(error)) {
    selectedError = "timeout";
  } else {
    selectedError = "callback";
  }
  return {
    kind: "cancel",
    id,
    error: selectedError,
  };
}
function decision(response: JsonRecord | undefined): Command {
  const id = stringField(response, "request_id") ?? "";
  const body = recordField(response, "response");
  if (!id) {
    return { kind: "invalid", id, isReply: true };
  }
  const call = stringField(body, "toolUseID");
  if (body?.toolUseID !== undefined && (call?.length ?? 0) === 0) {
    return { kind: "invalid", id, isReply: true };
  }
  if (response?.subtype === "success" && body && body.behavior === undefined) {
    return { kind: "hostReply", id, result: body };
  }
  if (response?.subtype === "error") {
    return callbackError(id, response);
  }
  if (response?.subtype !== "success" || !body) {
    return { kind: "invalid", id, isReply: true };
  }
  return permission(id, body, call);
}
function permission(id: string, body: JsonRecord, call: string | undefined): Command {
  const answer = recordField(body, "updatedInput");
  const route = { ...(call !== undefined && { call }) };
  if (body.behavior === "deny") {
    const message = stringField(body, "message");
    return {
      kind: "decision",
      id,
      ...route,
      verdict: "deny",
      ...(message !== undefined && message.trim() !== "" && { message }),
      ...(body.interrupt === true && { isInterrupt: true }),
    };
  }
  const changes = body.updatedPermissions;
  if (
    body.behavior !== "allow" ||
    (body.updatedInput !== undefined && !answer) ||
    (changes !== undefined && !(Array.isArray(changes) && changes.every(isJsonRecord) === true))
  ) {
    return { kind: "invalid", id, isReply: true };
  }
  let edits: { updatedPermissions?: JsonRecord[] };
  if (changes === undefined) {
    edits = {};
  } else {
    edits = { updatedPermissions: changes };
  }
  if (answer) {
    return { kind: "decision", id, ...route, ...edits, verdict: "answer", answer };
  }
  return { kind: "decision", id, ...route, ...edits, verdict: "allow" };
}

export { decision, user };
