import { optional, readFields, readName, readText } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readStartForms } from "./configured-profile-fields.policy.ts";
import type { SessionRegistryLayout } from "./harness.types.ts";
import { SESSION_REGISTRY_KEYS } from "./profile-keys.policy.ts";

/** Literal roots may be home-relative, ~/ paths or absolute globs; traversal segments are refused. */
function readRoot(raw: unknown, index: number): Result<string, string> {
  const root = readText(raw, `sessionRegistry.roots[${index}]`);
  if (!root.ok) {
    return root;
  }
  if (root.value.includes("${")) {
    return err(`sessionRegistry.roots[${index}] must not contain environment templates`);
  }
  if (root.value.split("/").some((segment) => segment === "." || segment === "..")) {
    return err(`sessionRegistry.roots[${index}] must not contain . or .. segments`);
  }
  return root;
}

/** The profile data for a harness's on-disk live-session registry. */
export function readSessionRegistry(raw: unknown): Result<SessionRegistryLayout, string> {
  const fields = readFields(raw, { at: "sessionRegistry", keys: SESSION_REGISTRY_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const listed = fields.value.roots;
  if (!Array.isArray(listed) || listed.length === 0) {
    return err("sessionRegistry.roots must be a non-empty list of folders");
  }
  const roots: string[] = [];
  for (const [index, root] of listed.entries()) {
    const read = readRoot(root, index);
    if (!read.ok) {
      return read;
    }
    roots.push(read.value);
  }
  const sessionIdField = readName(fields.value.sessionIdField, "sessionRegistry.sessionIdField");
  if (!sessionIdField.ok) {
    return sessionIdField;
  }
  const pidField = optional(fields.value.pidField, (present) =>
    readName(present, "sessionRegistry.pidField"),
  );
  if (!pidField.ok) {
    return pidField;
  }
  const procStartField = optional(fields.value.procStartField, (present) =>
    readName(present, "sessionRegistry.procStartField"),
  );
  if (!procStartField.ok) {
    return procStartField;
  }
  const procStartForms = optional(fields.value.procStartForms, (present) =>
    readStartForms(present, "sessionRegistry.procStartForms"),
  );
  if (!procStartForms.ok) {
    return procStartForms;
  }
  return ok({
    roots,
    sessionIdField: sessionIdField.value,
    pidField: pidField.value,
    procStartField: procStartField.value,
    ...(procStartForms.value !== undefined && { procStartForms: procStartForms.value }),
  });
}
