import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { planField, settingsField, toldFrame } from "../acp/acp-notifications.policy.ts";
import type { LiveLine } from "./codex-live-line.service.ts";

/*
 * What Codex says of itself rather than of its answer: its plan (`turn/plan/updated`) and its settings
 * (`thread/settings/updated`). Desktop is drawn neither; whoever reads the session as facts takes them from here.
 */

function planToldOf(line: LiveLine, uuid: string): JsonRecord {
  return toldFrame(
    line.live.sessionId,
    uuid,
    planField(arrayField(line.params, "plan").filter(isJsonRecord)),
  );
}

function settingsToldOf(line: LiveLine, uuid: string): JsonRecord {
  const settings = recordField(line.params, "threadSettings");
  const told = wireObject([
    ["model", stringField(settings, "model")],
    ["effort", stringField(settings, "effort")],
  ]);
  return toldFrame(line.live.sessionId, uuid, settingsField(told));
}

export { planToldOf, settingsToldOf };
