import { isJsonObjectValue } from "./field-readers.ts";
import type { IsolationSummary } from "./isolation.types.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";

const ISOLATION_RESOURCE_ID: RegExp = /^res_[a-f0-9]{32}$/u;
function readIsolation(value: JsonValue | undefined): IsolationSummary | undefined {
  if (!isJsonObjectValue(value)) {
    return;
  }
  const { mode, resourceId, cleanupStatus, profile, reason } = value;
  if (mode !== "ephemeral" && mode !== "openshell") {
    return;
  }
  if (typeof resourceId !== "string" || !ISOLATION_RESOURCE_ID.test(resourceId)) {
    return;
  }
  if (
    cleanupStatus !== "active" &&
    cleanupStatus !== "pending" &&
    cleanupStatus !== "quarantined" &&
    cleanupStatus !== "reclaimed" &&
    cleanupStatus !== "failed"
  ) {
    return;
  }
  const optional: { profile?: string; reason?: string } = {};
  if (typeof profile === "string") {
    optional.profile = profile;
  }
  if (typeof reason === "string") {
    optional.reason = reason;
  }
  return { mode, resourceId, cleanupStatus, ...optional };
}
function isolationFields(summary: IsolationSummary | undefined): JsonObject {
  if (summary === undefined) {
    return {};
  }
  return { isolation: { ...summary } };
}

export { ISOLATION_RESOURCE_ID, isolationFields, readIsolation };
