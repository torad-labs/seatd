import type { Policy, Source } from "./program.types.ts";
import { named } from "./requirements.policy.ts";
import { isRecord, positive } from "./schema.policy.ts";

const maximum = 64;
const policyFields = new Set([
  "rule",
  "role",
  "checkpoint",
  "visible",
  "limit",
  "mode",
  "learning",
  "overrides",
]);
const overrideFields = new Set(["fromChoice", "mode", "checkpoint", "learning"]);
const roleName = /^(?=.{1,32}$)[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u;
const checkpointName = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$/u;
const POLICY_MODES = new Set<string>(["rule", "control", "shadow", "human", "model"]);

function validateOverrides(policy: Policy): void {
  if (policy.learning !== undefined && typeof policy.learning !== "boolean") {
    throw new Error("Expected boolean learning permission");
  }
  if (policy.overrides === undefined) {
    return;
  }
  if (!Array.isArray(policy.overrides) || policy.overrides.length > policy.limit) {
    throw new Error("Expected bounded policy overrides");
  }
  let last = 0;
  for (const override of policy.overrides) {
    if (
      !isRecord(override) ||
      Object.keys(override).some((key) => !overrideFields.has(key)) ||
      !positive(override.fromChoice) ||
      override.fromChoice <= last ||
      override.fromChoice > policy.limit ||
      typeof override.mode !== "string" ||
      !POLICY_MODES.has(override.mode) ||
      typeof override.checkpoint !== "string" ||
      !checkpointName.test(override.checkpoint) ||
      (override.learning !== undefined && typeof override.learning !== "boolean")
    ) {
      throw new Error("Expected ordered policy overrides with a pinned checkpoint and mode");
    }
    last = override.fromChoice;
  }
}

/** A policy as every plan pins it, whatever order its author wrote it in. */
function canonicalPolicy(policy: Policy): Policy {
  const { rule, role, checkpoint, visible, limit, mode, learning, overrides } = policy;
  return {
    rule,
    role,
    checkpoint,
    visible: visible.toSorted(),
    limit,
    mode,
    ...(learning !== undefined && { learning }),
    ...(overrides && { overrides }),
  };
}

function policyFor(source: Source, policy: Policy): Policy {
  const { rule, role, checkpoint, visible, limit, mode } = policy;
  const choice = source.rules.find((controller) => controller.id === rule)?.intent;
  let menu = choice;
  if (choice?.kind === "match") {
    const guarded = choice.branches.filter(({ intent }) => intent.kind === "choose");
    if (guarded.length === 1) {
      menu = guarded[0]?.intent;
    }
  }
  if (menu?.kind !== "choose") {
    throw new Error("Policy needs a choice rule");
  }
  if ("options" in menu) {
    if (Object.keys(menu.options).length < 2) {
      throw new Error("Policy choice menu needs at least two options");
    }
  } else if (menu.yes.kind !== "request" || menu.no.kind !== "request") {
    throw new Error("Policy needs a choice between two requests");
  }
  if (
    !isRecord(policy) ||
    Object.keys(policy).some((key) => !policyFields.has(key)) ||
    typeof role !== "string" ||
    !roleName.test(role) ||
    ["host", "seat", "attach"].includes(role) ||
    typeof checkpoint !== "string" ||
    !checkpointName.test(checkpoint) ||
    !positive(limit) ||
    limit > maximum ||
    !POLICY_MODES.has(mode)
  ) {
    throw new Error("Expected a pinned policy role, checkpoint, mode and finite budget");
  }
  if (
    !Array.isArray(visible) ||
    visible.length > maximum ||
    ![...visible].every((key) => named(key) && Object.hasOwn(source.initial, key)) ||
    new Set(visible).size !== visible.length
  ) {
    throw new Error("Expected distinct visible state keys");
  }
  validateOverrides(policy);
  return canonicalPolicy(policy);
}

export { canonicalPolicy, policyFor };
