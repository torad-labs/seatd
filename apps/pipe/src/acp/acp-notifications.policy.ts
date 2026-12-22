import { parsedSeatLine } from "../pipe/pipe-open-turn.policy.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { Noted } from "./acp-interaction-work.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/** Session updates that mirror settings state rather than agent work on the prompt. */
const SETTINGS_NOTICE_UPDATES: ReadonlySet<string> = new Set(["current_mode_update", "config_option_update"]);

/** Whether a `session/update` kind that renders as `system/informational` represents agent work (e.g. `plan`). */
function isWorkNoticeUpdate(kind: string | undefined): boolean {
  return kind !== undefined && !SETTINGS_NOTICE_UPDATES.has(kind);
}

/** Program settings a config option holds, by the option's id. */
const SETTING_OPTIONS: ReadonlyMap<string, string> = new Map([
  ["model", "model"],
  ["thought_level", "effort"],
  ["mode", "mode"],
]);

/** A plan as a program keeps it, for whoever reads this stream as facts. Desktop does not read the field. */
function planField(steps: readonly JsonRecord[]): JsonRecord {
  return wireObject([["seatd_plan", steps]]);
}

/** The settings a program says it runs with, for whoever reads this stream as facts. Desktop does not read the field. */
function settingsField(settings: JsonRecord): JsonRecord {
  return wireObject([["seatd_settings", settings]]);
}

const TOLD = "seatd_told";

/** A frame that holds such fields alone, for what Desktop has never been shown. */
function toldFrame(sessionId: string, uuid: string, field: JsonRecord): JsonRecord {
  return notificationFrame(sessionId, uuid, { subtype: TOLD, ...field });
}

/** Whether a line is such a frame. It has been read by the time it would reach Desktop, which has no use for it. */
function isToldLine(line: string): boolean {
  if (!line.includes(`"${TOLD}"`)) {
    return false;
  }
  const frame = parsedSeatLine(line);
  return frame?.type === "system" && frame.subtype === TOLD;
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

function planStepsOf(update: JsonRecord): JsonRecord[] {
  return arrayField(update, "entries")
    .filter(isJsonRecord)
    .map((entry) => ({ title: stringField(entry, "content"), status: stringField(entry, "status") }));
}

function configSettingsOf(update: JsonRecord): JsonRecord {
  const options = arrayField(update, "configOptions").filter(isJsonRecord);
  return wireObject(
    options.flatMap((option): [string, string | undefined][] => {
      const setting = SETTING_OPTIONS.get(stringField(option, "id") ?? "");
      if (setting === undefined) {
        return [];
      }
      return [[setting, stringField(option, "currentValue")]];
    }),
  );
}

/** A notice with the fields it stands for. Where there is nothing to draw, as of a plan now empty, the fields go alone. */
function withField(event: JsonRecord | undefined, field: JsonRecord | undefined): JsonRecord | undefined {
  if (field === undefined) {
    return event;
  }
  return { ...(event ?? { subtype: TOLD }), ...field };
}

function planOf(update: JsonRecord): JsonRecord | undefined {
  if (!Array.isArray(update.entries)) {
    return undefined;
  }
  return planField(planStepsOf(update));
}

function configOf(update: JsonRecord): JsonRecord | undefined {
  const settings = configSettingsOf(update);
  if (Object.keys(settings).length === 0) {
    return undefined;
  }
  return settingsField(settings);
}

/** What an update says of the session itself, for the trace: its plan, or the settings `agy` runs with. */
function notedIn(update: JsonRecord): Noted | undefined {
  if (update.sessionUpdate === "plan" && Array.isArray(update.entries)) {
    return { kind: "plan", status: "set", steps: planStepsOf(update) };
  }
  let settings: JsonRecord = {};
  if (update.sessionUpdate === "current_mode_update") {
    settings = wireObject([["mode", stringField(update, "currentModeId")]]);
  } else if (update.sessionUpdate === "config_option_update") {
    settings = configSettingsOf(update);
  }
  if (Object.keys(settings).length === 0) {
    return undefined;
  }
  return { kind: "settings", status: "program", settings };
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
      return withField(notice(planText(update)), planOf(update));
    case "current_mode_update": {
      const mode = stringField(update, "currentModeId");
      // Multiple Desktop restrictions use the same upstream mode. A notice cannot change them.
      if (mode !== undefined) {
        return withField(notice(`Agent mode: ${mode}`), settingsField({ mode }));
      }
      return undefined;
    }
    case "config_option_update":
      return withField(notice(configText(update)), configOf(update));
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

export {
  isToldLine,
  isWorkNoticeUpdate,
  notedIn,
  notificationFrame,
  planField,
  processNoticeOf,
  sessionNoticeOf,
  settingsField,
  toldFrame,
};
