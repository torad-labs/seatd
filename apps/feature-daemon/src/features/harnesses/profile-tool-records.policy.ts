import { readFields } from "@seatd/pipe-plan/profile-fields";
import { ok, type Result } from "#kernel/result.ts";
import type { ToolRecordRules } from "./harness.types.ts";
import { readList, readRule } from "./pipe-inbox-records.policy.ts";
import { TOOL_RECORD_KEYS } from "./profile-keys.policy.ts";

/**
 * `status.tools`: the transcript records that start the program's tool uses and those that end them, in the record
 * grammar `pipeInbox.records` uses. A tool use started in the tail and not ended there is open, so a silent turn waits
 * on that tool rather than on the model.
 */
export function readToolRecords(raw: unknown): Result<ToolRecordRules, string> {
  const fields = readFields(raw, { at: "status.tools", keys: TOOL_RECORD_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const started = readList(fields.value.started, { at: "status.tools.started", read: readRule });
  if (!started.ok) {
    return started;
  }
  const ended = readList(fields.value.ended, { at: "status.tools.ended", read: readRule });
  if (!ended.ok) {
    return ended;
  }
  return ok({ started: started.value, ended: ended.value });
}
