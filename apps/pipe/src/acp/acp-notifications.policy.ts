import { parsedSeatLine } from "../pipe/pipe-open-turn.policy.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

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

function configOf(update: JsonRecord): JsonRecord | undefined {
  const settings = configSettingsOf(update);
  if (Object.keys(settings).length === 0) {
    return undefined;
  }
  return settingsField(settings);
}

/** What an update says of the session's plan or settings, in the fields a frame holds them by. */
function sessionFieldsOf(update: JsonRecord): JsonRecord | undefined {
  switch (update.sessionUpdate) {
    case "plan":
      return planField(planStepsOf(update));
    case "current_mode_update":
      return settingsField({ mode: update.currentModeId });
    case "config_option_update":
      return configOf(update);
    default:
      return undefined;
  }
}

function notificationFrame(sessionId: string, uuid: string, event: JsonRecord): JsonRecord {
  return { type: "system", ...event, uuid, ...wireObject([["session_id", sessionId]]) };
}

/** A warning Desktop shows the person in the conversation. */
function warningFrame(sessionId: string, uuid: string, content: string): JsonRecord {
  return notificationFrame(sessionId, uuid, { subtype: "informational", level: "warning", content });
}

export { isToldLine, notificationFrame, planField, sessionFieldsOf, settingsField, toldFrame, warningFrame };
