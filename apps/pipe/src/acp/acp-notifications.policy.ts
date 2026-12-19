import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/** Session updates that mirror settings state rather than agent work on the prompt. */
const SETTINGS_NOTICE_UPDATES: ReadonlySet<string> = new Set(["current_mode_update", "config_option_update"]);

/** Whether a `session/update` kind that renders as `system/informational` represents agent work (e.g. `plan`). */
function isWorkNoticeUpdate(kind: string | undefined): boolean {
  return kind !== undefined && !SETTINGS_NOTICE_UPDATES.has(kind);
}

/** Session notices are not model output. They never start a turn or complete somebody else's task. */
function notice(content: string | undefined): JsonRecord | undefined {
  if (content === undefined || content.trim().length === 0) {
    return undefined;
  }
  return { subtype: "informational", content, level: "notice" };
}

function planText(update: JsonRecord): string {
  const lines: string[] = [];
  for (const entry of arrayField(update, "entries")) {
    if (isJsonRecord(entry) && typeof entry.content === "string") {
      const status = stringField(entry, "status");
      if (status === undefined) {
        lines.push(entry.content);
      } else {
        lines.push(`[${status}] ${entry.content}`);
      }
    }
  }
  return lines.join("\n");
}

function configText(update: JsonRecord): string {
  const lines: string[] = [];
  for (const option of arrayField(update, "configOptions")) {
    if (isJsonRecord(option)) {
      // Never forward arbitrary configuration values, paths or authentication material to the transcript.
      const key = stringField(option, "id");
      const value = stringField(option, "currentValue");
      if ((key === "model" || key === "thought_level") && value !== undefined) {
        lines.push(`${key}: ${value}`);
      }
    }
  }
  return lines.join("\n");
}

/** Only display fields cross protocols. A notification cannot grant privileges or introduce a control frame. */
function sessionNoticeOf(update: JsonRecord): JsonRecord | undefined {
  switch (update.sessionUpdate) {
    case "session_info_update": {
      const title = stringField(update, "title");
      if (title !== undefined && title.trim().length > 0) {
        return { subtype: "session_title_changed", title };
      }
      return undefined;
    }
    case "plan":
      return notice(planText(update));
    case "current_mode_update": {
      const mode = stringField(update, "currentModeId");
      // Multiple Desktop restrictions use the same upstream mode. A notice cannot change them.
      if (mode !== undefined) {
        return notice(`Agent mode: ${mode}`);
      }
      return undefined;
    }
    case "config_option_update":
      return notice(configText(update));
    default:
      return notice(stringField(update, "message") ?? stringField(update, "text"));
  }
}

function processNoticeOf(method: string, params: JsonRecord): JsonRecord | undefined {
  if (method === "notifications/message") {
    return notice(stringField(params, "data") ?? stringField(params, "message"));
  }
  return notice(stringField(params, "message") ?? stringField(params, "text"));
}

function notificationFrame(sessionId: string, uuid: string, event: JsonRecord): JsonRecord {
  return { type: "system", ...event, uuid, ...wireObject([["session_id", sessionId]]) };
}

export { isWorkNoticeUpdate, notificationFrame, processNoticeOf, sessionNoticeOf };
