import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Display information the session publishes beside the interaction trace. Only these fields cross the record wire.
 * None of them can open or close a turn, task or prompt, authorize a call, or change the session's settings.
 */

function noticeOf(line: JsonRecord): JsonRecord | undefined {
  switch (line.subtype) {
    case "informational": {
      const text = stringField(line, "content");
      if (text === undefined) {
        return undefined;
      }
      return {
        kind: "notice",
        status: "message",
        text,
        level: stringField(line, "level"),
      };
    }
    case "session_state_changed":
      // A wake can be visible before the agent says anything. It is not an open turn.
      if (line.state === "running" || line.state === "idle") {
        return { kind: "notice", status: "activity", state: line.state };
      }
      return undefined;
    case "init":
      return {
        kind: "notice",
        status: "opened",
        model: stringField(line, "model"),
        mode: stringField(line, "permissionMode"),
        cwd: stringField(line, "cwd"),
        version: stringField(line, "claude_code_version"),
        capabilities: arrayField(line, "capabilities"),
        commands: arrayField(line, "slash_commands"),
        skills: arrayField(line, "skills"),
        servers: arrayField(line, "mcp_servers"),
      };
    default:
      return undefined;
  }
}

/** A subagent's displayed calls are not calls of the parent, and never ask leave to run. */
function childTools(line: JsonRecord): JsonRecord | undefined {
  const parent = stringField(line, "parent_tool_use_id");
  if (parent === undefined) {
    return undefined;
  }
  const tools = arrayField(recordField(line, "message"), "content")
    .filter(isJsonRecord)
    .flatMap((block) => {
      const name = stringField(block, "name");
      const input = recordField(block, "input");
      if (block.type !== "tool_use" || name === undefined || input === undefined) {
        return [];
      }
      return [{ name, input }];
    });
  if (tools.length === 0) {
    return undefined;
  }
  return { kind: "childTools", call: parent, tools };
}

/** Desktop also lists foreground calls and carried rows, neither of which implies a new background task. */
function taskDisplay(line: JsonRecord): JsonRecord | undefined {
  const task = stringField(line, "task_id");
  const call = stringField(line, "tool_use_id");
  const work = stringField(line, "task_type");
  if (task === undefined || call === undefined || work === undefined) {
    return undefined;
  }
  const row = { task, call, work, isBackgrounded: line.is_backgrounded === true };
  const title = stringField(line, "description");
  const summary = stringField(line, "summary");
  switch (line.subtype) {
    case "task_started":
      return {
        kind: "taskRow",
        status: "started",
        ...row,
        title,
        subagent: stringField(line, "subagent_type"),
      };
    case "task_progress":
      return { kind: "taskProgress", ...row, title, summary };
    case "task_notification":
      return { kind: "taskRow", status: "ended", ...row, outcome: line.status, summary };
    default:
      return undefined;
  }
}

/** Only the transcript identity crosses this path. Text and tools still come from the interaction facts. */
function messageOf(line: JsonRecord): JsonRecord | undefined {
  if (
    (line.parent_tool_use_id !== undefined && line.parent_tool_use_id !== null) ||
    line.isSidechain === true
  ) {
    return childTools(line);
  }
  if (line.type === "stream_event") {
    const event = recordField(line, "event");
    const id = stringField(recordField(event, "message"), "id");
    if (event?.type === "message_start" && id !== undefined) {
      return { kind: "messageBoundary", status: "opened", id };
    }
    return undefined;
  }
  const message = recordField(line, "message");
  const id = stringField(message, "id");
  if (id === undefined || typeof line.uuid !== "string") {
    return undefined;
  }
  return { kind: "messageBoundary", status: "block", id, uuid: line.uuid };
}

function displayLine(line: JsonRecord): JsonRecord | undefined {
  if (line.type === "user" && line.isReplay === true && typeof line.uuid === "string") {
    // A steer may be shown before the session knows if it entered. This is no entry evidence.
    const origin = recordField(line, "origin");
    const content = stringField(recordField(line, "message"), "content");
    if (line.isMeta === true && origin?.kind === "peer" && content !== undefined) {
      // The peer socket, not this client, supplied the message. Its sender and text are part of the display.
      return { kind: "inputShown", input: line.uuid, peer: { origin, content } };
    }
    return { kind: "inputShown", input: line.uuid };
  }
  if (line.type === "assistant" || line.type === "stream_event") {
    return messageOf(line);
  }
  if (line.type !== "system") {
    return undefined;
  }
  if (line.subtype === "background_tasks_changed") {
    const rows = arrayField(line, "tasks")
      .filter(isJsonRecord)
      .map((row) => ({
        task: stringField(row, "task_id"),
        work: stringField(row, "task_type"),
        title: stringField(row, "description"),
      }));
    return { kind: "taskList", rows };
  }
  return taskDisplay(line) ?? noticeOf(line);
}

function closingReason(line: JsonRecord): string | undefined {
  if (
    line.type !== "stream_event" ||
    (line.parent_tool_use_id ?? null) !== null ||
    line.isSidechain === true
  ) {
    return undefined;
  }
  const event = recordField(line, "event");
  if (event?.type === "message_delta") {
    return stringField(recordField(event, "delta"), "stop_reason");
  }
  return undefined;
}

/** Claude puts the reason on message_delta, which has no message id. Keep the join local to this stream. */
function createDisplayReader(): (line: JsonRecord) => JsonRecord | undefined {
  let active: { id: string; index: number; uuid?: string } | undefined;
  return (line: JsonRecord): JsonRecord | undefined => {
    const display = displayLine(line);
    if (display?.kind === "messageBoundary" && typeof display.id === "string") {
      if (display.status === "opened") {
        active = { id: display.id, index: 0 };
      } else if (active?.id === display.id && typeof display.uuid === "string") {
        active.uuid = display.uuid;
        const { index } = active;
        active.index += 1;
        return { ...display, index };
      }
    }
    const reason = closingReason(line);
    if (active?.uuid !== undefined && reason !== undefined) {
      const { id, uuid } = active;
      active = undefined;
      return { kind: "messageBoundary", status: "closed", id, uuid, reason };
    }
    return display;
  };
}

export { createDisplayReader };
