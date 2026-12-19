import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { PeerOutcome, PeerWireMessage, PeerWireReceipt } from "./acp-peer.types.ts";

const PEER_PROTOCOL = 1;
const PEER_MAX_LINE_BYTES = 65_536;
const PEER_MAX_TEXT_BYTES = 32_768;
const MAX_ORIGIN_BODY_CHARS = 8000;
const MAX_DETAIL_CHARS = 200;
const PEER_LEAD_IDLE = "Another Claude session sent a message:\n";
const PEER_LEAD_WORKING = "Another Claude session sent a message while you were working:\n";
const RECEIPT_ACTION = "peer_message_status";
const RECEIPT_STATUSES: readonly PeerWireReceipt["status"][] = [
  "delivered",
  "dropped",
  "refused",
  "denied",
  "held",
  "expired",
];
const ENVELOPE_START = /<(?=\s*(?:\/\s*)?cross-session-message)/giu;
const ENVELOPE =
  /^<cross-session-message\b(?<attributes>[^>]*)>\n(?<text>[\s\S]*)\n<\/cross-session-message>$/u;
const ATTRIBUTE = /(?<name>[A-Za-z][A-Za-z0-9-]*)="(?<value>[^"]*)"/gu;
const UNSAFE_ATTRIBUTE = /["<>\r\n]/u;

type PeerAuthLine =
  | { readonly kind: "absent" | "malformed" }
  | { readonly kind: "token"; readonly token: string };

function parseObject(line: string): JsonRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    // A peer socket ignores unrecognized lines.
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

function peerAuthLine(line: string): PeerAuthLine {
  const frame = parseObject(line);
  if (frame?.type !== "auth") {
    return { kind: "absent" };
  }
  if (typeof frame.token !== "string") {
    return { kind: "malformed" };
  }
  return { kind: "token", token: frame.token };
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const text: string[] = [];
  for (const block of content) {
    if (isJsonRecord(block) && block.type === "text" && typeof block.text === "string") {
      text.push(block.text);
    }
  }
  if (text.length === 0) {
    return undefined;
  }
  return text.join("");
}

function decodeMessage(frame: JsonRecord): PeerWireMessage | undefined {
  const content = contentText(recordField(frame, "message")?.content);
  if (content === undefined) {
    return undefined;
  }
  const envelope = ENVELOPE.exec(content);
  const attributes = new Map<string, string>();
  for (const match of (envelope?.groups?.attributes ?? "").matchAll(ATTRIBUTE)) {
    const name = match.groups?.name;
    const value = match.groups?.value;
    if (name !== undefined && value !== undefined) {
      attributes.set(name, value);
    }
  }
  return {
    kind: "message",
    id: stringField(frame, "msg_id"),
    address: stringField(frame, "from") ?? attributes.get("from"),
    name: attributes.get("from-name"),
    text: envelope?.groups?.text ?? content,
  };
}

function decodeReceipt(frame: JsonRecord): PeerWireReceipt | undefined {
  const status = RECEIPT_STATUSES.find((candidate) => candidate === frame.status);
  if (frame.action !== RECEIPT_ACTION || status === undefined) {
    return undefined;
  }
  return {
    kind: "receipt",
    id: stringField(frame, "orig_msg_id"),
    status,
    address: stringField(frame, "from"),
    detail: (stringField(frame, "status_detail") ?? stringField(frame, "drop_reason"))?.slice(
      0,
      MAX_DETAIL_CHARS,
    ),
  };
}

function decodePeerFrame(line: string): PeerWireMessage | PeerWireReceipt | undefined {
  const frame = parseObject(line);
  if (frame?.type === "user") {
    return decodeMessage(frame);
  }
  if (frame?.type === "control") {
    return decodeReceipt(frame);
  }
  return undefined;
}

function safePeerAttribute(value: string | undefined): string | undefined {
  if (value !== undefined && !UNSAFE_ATTRIBUTE.test(value)) {
    return value;
  }
  return undefined;
}

function peerEnvelope(frame: PeerWireMessage): string {
  let address = "";
  const from = safePeerAttribute(frame.address);
  if (from !== undefined) {
    address = ` from="${from}"`;
  }
  const name = safePeerAttribute(frame.name) ?? "peer";
  const text = frame.text.replaceAll(ENVELOPE_START, "<\\");
  return `<cross-session-message${address} from-name="${name}">\n${text}\n</cross-session-message>`;
}

function safePeerName(value: string | undefined): string | undefined {
  const safe = safePeerAttribute(value);
  if (safe !== undefined && safe.trim().length > 0) {
    return safe;
  }
  return undefined;
}

/**
 * Builds the Claude stream-json `user` line for a `cc-socks` peer message in Claude Code's shape: `isMeta: true`,
 * the idle/working lead-in phrase that sets Desktop's `deliveredWhile`, and `origin.name` / `origin.body` (omitted
 * when blank, unsafe, or above `MAX_ORIGIN_BODY_CHARS`; Desktop falls back to `message.content` when `body` is absent).
 */
function peerUserLine(
  message: PeerWireMessage,
  uuid: string,
  options?: { readonly isWorking?: boolean },
): JsonRecord {
  let lead = PEER_LEAD_IDLE;
  if (options?.isWorking === true) {
    lead = PEER_LEAD_WORKING;
  }
  let body: string | undefined;
  if (message.text.length <= MAX_ORIGIN_BODY_CHARS) {
    body = message.text;
  }
  return wireObject([
    ["type", "user"],
    ["uuid", uuid],
    ["isMeta", true],
    ["parent_tool_use_id", null],
    ["priority", "next"],
    ["message", { role: "user", content: `${lead}${peerEnvelope(message)}` }],
    [
      "origin",
      wireObject([
        ["kind", "peer"],
        ["msg_id", message.id],
        ["from", safePeerAttribute(message.address)],
        ["name", safePeerName(message.name)],
        ["body", body],
      ]),
    ],
  ]);
}

function encodePeerReceipt(options: {
  readonly id: string;
  readonly originalId: string;
  readonly address: string;
  readonly outcome: PeerOutcome;
}): string {
  return `${JSON.stringify(
    wireObject([
      ["msgV", PEER_PROTOCOL],
      ["msg_id", options.id],
      ["type", "control"],
      ["action", RECEIPT_ACTION],
      ["status", options.outcome.status],
      ["orig_msg_id", options.originalId],
      ["from", options.address],
      ["status_detail", options.outcome.detail?.slice(0, MAX_DETAIL_CHARS)],
    ]),
  )}\n`;
}

export {
  decodePeerFrame,
  encodePeerReceipt,
  PEER_MAX_LINE_BYTES,
  PEER_MAX_TEXT_BYTES,
  PEER_PROTOCOL,
  peerAuthLine,
  peerEnvelope,
  peerUserLine,
  safePeerAttribute,
};
