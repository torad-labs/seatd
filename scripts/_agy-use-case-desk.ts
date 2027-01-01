// Plays Claude Desktop on one real `seatd-pipe` session, for the use cases of `_agy-use-cases.ts`: it sends what Desktop
// sends, and answers what Desktop is asked.

import {
  arrayField,
  isJsonRecord,
  recordField,
  stringField,
  wireObject,
} from "../apps/pipe/src/acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../apps/pipe/src/acp/acp-json.types.ts";
import { LiveSession, looksUntil } from "./agy-live-session.ts";

const REPLY_MS = 20_000;
const TURN_MS = 75_000;
const OPEN_MS = 45_000;
const WINDOW = "desktop-1";
/** What one window of Desktop says it can do for the program it runs. */
const WINDOW_ANSWERS = ["ui_copy", "ui_prompt_read", "ui_prompt_fill"];

/** What Desktop answers a request, or nothing while the person has not answered it. */
type Ask = (request: JsonRecord) => JsonRecord | undefined;
interface Message {
  readonly content: JsonValue;
  /** As Desktop marks one sent while an answer is being written. */
  readonly isNext?: boolean;
}

function requestOf(frame: JsonRecord): JsonRecord | undefined {
  if (frame.type !== "control_request") {
    return undefined;
  }
  return recordField(frame, "request");
}
function blocksOf(frame: JsonRecord): readonly JsonRecord[] {
  const content = recordField(frame, "message")?.content;
  if (!Array.isArray(content)) {
    return [];
  }
  return content.filter(isJsonRecord);
}

function priorityOf(isNext: boolean | undefined): readonly (readonly [string, string])[] {
  if (isNext === true) {
    return [["priority", "next"]];
  }
  return [];
}

function refused(): JsonRecord {
  return { behavior: "deny", message: "The person said no." };
}

class Desk extends LiveSession {
  /** What the program asked, in order, and what this Desktop answers it. */
  readonly asked: JsonRecord[] = [];
  onAsk: Ask = refused;

  send(frame: JsonRecord): void {
    this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
    this.proc.stdin.flush();
  }

  override seen(frame: JsonRecord): void {
    super.seen(frame);
    const request = requestOf(frame);
    if (request === undefined) {
      return;
    }
    this.asked.push(request);
    const answer = this.onAsk(request);
    if (answer !== undefined) {
      this.answer(frame, answer);
    }
  }

  /** Answers the request `frame` carries. */
  answer(frame: JsonRecord, answer: JsonRecord): void {
    const response = wireObject([
      ["subtype", "success"],
      ["request_id", frame.request_id],
      ["response", answer],
    ]);
    this.send(
      wireObject([
        ["type", "control_response"],
        ["response", response],
      ]),
    );
  }

  /** How often the person was asked to allow something. */
  get leaves(): number {
    return this.asked.filter((request) => request.subtype === "can_use_tool").length;
  }

  /** The id Desktop keeps for this chat: the newest one the program named. */
  get chat(): string {
    const named = this.frames.findLast(({ frame }) => (stringField(frame, "session_id") ?? "") !== "");
    return stringField(named?.frame, "session_id") ?? "";
  }

  async find(
    what: string,
    from: number,
    ms: number,
    isWanted: (frame: JsonRecord) => boolean,
  ): Promise<JsonRecord> {
    const found = (): JsonRecord | undefined => {
      const frame = this.frames.slice(from).find((one) => isWanted(one.frame))?.frame;
      if (frame === undefined && this.isOver) {
        throw new Error(`the session ended while waiting for ${what}`);
      }
      return frame;
    };
    return await looksUntil(what, found, Date.now() + ms);
  }

  /** One control request and its answer. A refusal is an error that says what was answered. */
  async request(request: JsonRecord, ms: number = REPLY_MS): Promise<JsonRecord> {
    const response = await this.answerTo(request, ms);
    if (response.subtype !== "success") {
      throw new Error(stringField(response, "error") ?? "refused");
    }
    return recordField(response, "response") ?? {};
  }

  async answerTo(request: JsonRecord, ms: number = REPLY_MS): Promise<JsonRecord> {
    const id = crypto.randomUUID();
    const from = this.frames.length;
    this.send(
      wireObject([
        ["type", "control_request"],
        ["request_id", id],
        ["request", request],
      ]),
    );
    const frame = await this.find(
      `an answer to ${stringField(request, "subtype")}`,
      from,
      ms,
      (one) => one.type === "control_response" && recordField(one, "response")?.request_id === id,
    );
    return recordField(frame, "response") ?? {};
  }

  /** Opens the session as Desktop does, and attaches its window when the program can show things in one. */
  async open(request: JsonRecord = {}): Promise<JsonRecord> {
    const opened = await this.request({ subtype: "initialize", ...request }, OPEN_MS);
    if (arrayField(opened, "capabilities").includes("ui_surface_v1")) {
      await this.request(
        wireObject([
          ["subtype", "ui_attach"],
          ["client_id", WINDOW],
          ["surface", "desktop"],
          ["answers", WINDOW_ANSWERS],
        ]),
      );
    }
    return opened;
  }

  /** Types a message and names it. */
  type({ content, isNext }: Message): string {
    const uuid = crypto.randomUUID();
    this.send(
      wireObject([
        ["type", "user"],
        ["uuid", uuid],
        ["session_id", this.chat],
        ["parent_tool_use_id", null],
        ["client_platform", "desktop_app"],
        ["timestamp", new Date().toISOString()],
        ["message", { role: "user", content }],
        ...priorityOf(isNext),
      ]),
    );
    return uuid;
  }

  async state(uuid: string, states: readonly string[], ms: number = REPLY_MS): Promise<JsonRecord> {
    return await this.find(
      `${states.join(" or ")} for a message`,
      0,
      ms,
      (frame) => frame.command_uuid === uuid && states.includes(stringField(frame, "state") ?? ""),
    );
  }

  async end(uuid: string, ms: number = TURN_MS): Promise<JsonRecord> {
    return await this.find(
      "the turn's end",
      0,
      ms,
      (frame) => frame.type === "result" && frame.user_message_uuid === uuid,
    );
  }

  /** Sends a message and returns what was answered. */
  async reply(content: JsonValue, ms: number = TURN_MS): Promise<string> {
    const result = await this.end(this.type({ content }), ms);
    if (result.subtype !== "success" || result.is_error === true) {
      throw new Error(`the turn failed: ${stringField(result, "result") ?? stringField(result, "subtype")}`);
    }
    return stringField(result, "result") ?? "";
  }

  /** The content blocks of one kind the screen was given since the frame `from`. */
  blocks(from: number, kind: string): readonly JsonRecord[] {
    return this.frames.slice(from).flatMap(({ frame }) => blocksOf(frame).filter((one) => one.type === kind));
  }
}

export type { Ask };
export { Desk, requestOf };
