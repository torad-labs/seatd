import { isJsonRecord } from "#kernel/json-shape.ts";
import type { OpenShellProfile } from "./seat-isolation.types.ts";

const MAX_PATHS = 256;
const MAX_SECONDS = 3600;
const SELECTOR = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const IMAGE =
  /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?\/)?[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(?:@sha256:[a-f0-9]{64})?|@sha256:[a-f0-9]{64})$/u;
type Fields = Readonly<Record<string, unknown>>;

function exact(value: unknown, keys: readonly string[]): Fields {
  if (!isJsonRecord(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error("invalid isolation fields");
  }
  return value;
}
function absolute(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.includes("\0") ||
    value.split("/").includes("..")
  ) {
    throw new Error("expected absolute path");
  }
  return value;
}
function timeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_SECONDS) {
    throw new Error("invalid timeout");
  }
  return value;
}
function selector(value: unknown): string {
  if (typeof value !== "string" || !SELECTOR.test(value)) {
    throw new Error("invalid gateway or workspace");
  }
  return value;
}
function checkPaths(value: unknown, isWritable: boolean): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || value.length > MAX_PATHS) {
    throw new Error("invalid file policy");
  }
  for (const raw of value) {
    const path = absolute(raw);
    if (isWritable && !path.split("/").some((segment) => segment !== "" && segment !== ".")) {
      throw new Error("writable root");
    }
  }
}

function requireRestrictivePolicy(raw: unknown): void {
  const policy = exact(raw, [
    "version",
    "filesystem_policy",
    "landlock",
    "process",
    "network_policies",
    "network_middlewares",
  ]);
  const landlock = exact(policy.landlock, ["compatibility"]);
  const fs = exact(policy.filesystem_policy, ["include_workdir", "read_only", "read_write"]);
  if (policy.version !== 1 || landlock.compatibility !== "hard_requirement" || fs.include_workdir !== false) {
    throw new Error("restrictive policy required");
  }
  exact(policy.network_policies, []);
  if (policy.network_middlewares !== undefined) {
    exact(policy.network_middlewares, []);
  }
  if (policy.process !== undefined) {
    exact(policy.process, ["run_as_user", "run_as_group"]);
  }
  checkPaths(fs.read_only, false);
  checkPaths(fs.read_write, true);
}

function fieldsOf(
  raw: unknown,
): Pick<
  OpenShellProfile,
  "gateway" | "workspace" | "image" | "policy" | "provisionTimeoutSeconds" | "teardownTimeoutSeconds"
> {
  const fields = exact(raw, [
    "gateway",
    "workspace",
    "image",
    "policy",
    "provisionTimeoutSeconds",
    "teardownTimeoutSeconds",
  ]);
  const { image } = fields;
  if (typeof image !== "string" || image.startsWith("file:") || !IMAGE.test(image)) {
    throw new Error("expected OCI image");
  }
  return {
    gateway: selector(fields.gateway),
    workspace: selector(fields.workspace),
    image,
    policy: absolute(fields.policy),
    provisionTimeoutSeconds: timeout(fields.provisionTimeoutSeconds),
    teardownTimeoutSeconds: timeout(fields.teardownTimeoutSeconds),
  };
}

export { absolute, exact, fieldsOf, requireRestrictivePolicy };
