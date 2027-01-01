import { actionsOf } from "./capability-actions.policy.ts";
import { isToken } from "./expr.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import type { Capability, Policy, PolicyOverride, PolicyRunner, Source } from "./program-data.types.ts";
import { isRecord, positive, text } from "./schema.policy.ts";

const maximum = 64;
const HTTP_URL = /^https?:\/\/\S+$/u;
const policyFields = new Set([
  "rule",
  "role",
  "checkpoint",
  "visible",
  "limit",
  "mode",
  "learning",
  "overrides",
  "runner",
]);
const overrideFields = new Set(["fromChoice", "mode", "checkpoint", "learning", "runner"]);
const capabilityRunnerFields = new Set(["kind", "cap", "action"]);
const jsonlRunnerFields = new Set(["kind", "cmd", "cwd"]);
const httpRunnerFields = new Set(["kind", "url", "model", "headers"]);
const roleName = /^(?=.{1,32}$)[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u;
const checkpointName = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$/u;
const POLICY_MODES = new Set<string>(["rule", "control", "shadow", "human", "model"]);

interface PinPolicyOptions {
  readonly caps?: readonly Capability[];
}

function validateCapabilityRunner(
  runner: Record<string, unknown>,
  caps: readonly Capability[] | undefined,
): void {
  if (
    Object.keys(runner).some((key) => !capabilityRunnerFields.has(key)) ||
    !isToken(runner.cap) ||
    (runner.action !== undefined && !isToken(runner.action))
  ) {
    throw new Error("Expected a named policy runner capability and optional action");
  }
  if (caps !== undefined) {
    const cap = caps.find((entry) => entry.id === runner.cap);
    let targetAction = "decide";
    if (typeof runner.action === "string") {
      targetAction = runner.action;
    }
    const isExecutableCap =
      cap !== undefined && (cap.kind === "service" || cap.kind === "pipe-tool" || cap.kind === "pipe-agent");
    if (!(isExecutableCap && actionsOf(cap).includes(targetAction))) {
      throw new Error(`Policy runner capability ${runner.cap} must declare action ${targetAction}`);
    }
  }
}

function validateJsonlRunner(runner: Record<string, unknown>): void {
  const isValidCmd =
    Array.isArray(runner.cmd) &&
    runner.cmd.length > 0 &&
    runner.cmd.length <= maximum &&
    runner.cmd.every(text);
  if (
    Object.keys(runner).some((key) => !jsonlRunnerFields.has(key)) ||
    !isValidCmd ||
    (runner.cwd !== undefined && !text(runner.cwd))
  ) {
    throw new Error("Expected a bounded JSONL policy runner command");
  }
}

function validateHttpRunner(runner: Record<string, unknown>): void {
  const { headers } = runner;
  const isValidHeaders =
    headers === undefined ||
    (isRecord(headers) &&
      Object.keys(headers).length <= maximum &&
      Object.entries(headers).every(([key, value]) => text(key) && typeof value === "string"));
  if (
    Object.keys(runner).some((key) => !httpRunnerFields.has(key)) ||
    typeof runner.url !== "string" ||
    !HTTP_URL.test(runner.url) ||
    (runner.model !== undefined && !text(runner.model)) ||
    !isValidHeaders
  ) {
    throw new Error("Expected an HTTP policy runner URL and valid headers");
  }
}

function validateRunner(runner: unknown, caps: readonly Capability[] | undefined): void {
  if (runner === undefined) {
    return;
  }
  if (!isRecord(runner) || typeof runner.kind !== "string") {
    throw new Error("Expected a typed policy runner declaration");
  }
  if (runner.kind === "capability") {
    validateCapabilityRunner(runner, caps);
    return;
  }
  if (runner.kind === "jsonl") {
    validateJsonlRunner(runner);
    return;
  }
  if (runner.kind === "http") {
    validateHttpRunner(runner);
    return;
  }
  throw new Error(`Unknown policy runner kind: ${runner.kind}`);
}

function canonicalRunner(runner: PolicyRunner): PolicyRunner {
  if (runner.kind === "capability") {
    return {
      kind: "capability",
      cap: runner.cap,
      ...(runner.action !== undefined && { action: runner.action }),
    };
  }
  if (runner.kind === "jsonl") {
    return {
      kind: "jsonl",
      cmd: [...runner.cmd],
      ...(runner.cwd !== undefined && { cwd: runner.cwd }),
    };
  }
  let sortedHeaders: Record<string, string> | undefined;
  if (runner.headers !== undefined) {
    sortedHeaders = Object.fromEntries(
      Object.entries(runner.headers).toSorted(([left], [right]) => compareKey(left, right)),
    );
  }
  return {
    kind: "http",
    url: runner.url,
    ...(runner.model !== undefined && { model: runner.model }),
    ...(sortedHeaders !== undefined && { headers: sortedHeaders }),
  };
}

function canonicalOverride(override: PolicyOverride): PolicyOverride {
  return {
    fromChoice: override.fromChoice,
    mode: override.mode,
    checkpoint: override.checkpoint,
    ...(override.learning !== undefined && { learning: override.learning }),
    ...(override.runner !== undefined && { runner: canonicalRunner(override.runner) }),
  };
}

function validateOverrides(policy: Policy, caps: readonly Capability[] | undefined): void {
  if (policy.learning !== undefined && typeof policy.learning !== "boolean") {
    throw new Error("Expected boolean learning permission");
  }
  validateRunner(policy.runner, caps);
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
    validateRunner(override.runner, caps);
    last = override.fromChoice;
  }
}

/** A policy as every plan pins it, whatever order its author wrote it in. */
function canonicalPolicy(policy: Policy): Policy {
  const { rule, role, checkpoint, visible, limit, mode, learning, overrides, runner } = policy;
  return {
    rule,
    role,
    checkpoint,
    visible: visible.toSorted(),
    limit,
    mode,
    ...(learning !== undefined && { learning }),
    ...(overrides && { overrides: overrides.map(canonicalOverride) }),
    ...(runner !== undefined && { runner: canonicalRunner(runner) }),
  };
}

function canonicalPolicies(policies: readonly Policy[]): Policy[] {
  return policies.map(canonicalPolicy).toSorted((left, right) => compareKey(left.rule, right.rule));
}

function declaredPolicies(holder: {
  readonly policy?: Policy;
  readonly policies?: readonly Policy[];
}): readonly Policy[] {
  if (holder.policy !== undefined && holder.policies !== undefined) {
    throw new Error("Declare either policy or policies, not both");
  }
  if (holder.policies !== undefined) {
    return holder.policies;
  }
  if (holder.policy !== undefined) {
    return [holder.policy];
  }
  return [];
}

function requireChoiceRule(source: Source, rule: string): void {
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
}

function policyFor(source: Source, policy: Policy, options?: PinPolicyOptions): Policy {
  const { rule, role, checkpoint, visible, limit, mode } = policy;
  requireChoiceRule(source, rule);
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
    ![...visible].every((key) => isToken(key) && Object.hasOwn(source.initial, key)) ||
    new Set(visible).size !== visible.length
  ) {
    throw new Error("Expected distinct visible state keys");
  }
  validateOverrides(policy, options?.caps);
  return canonicalPolicy(policy);
}

function policiesFor(source: Source, policies: readonly Policy[], options?: PinPolicyOptions): Policy[] {
  if (!Array.isArray(policies) || policies.length === 0 || policies.length > maximum) {
    throw new Error("Expected a non-empty bounded policy list");
  }
  const seen = new Set<string>();
  const pinned: Policy[] = [];
  for (const entry of policies) {
    const validated = policyFor(source, entry, options);
    if (seen.has(validated.rule)) {
      throw new Error(`Duplicate policy rule: ${validated.rule}`);
    }
    seen.add(validated.rule);
    pinned.push(validated);
  }
  return pinned.toSorted((left, right) => compareKey(left.rule, right.rule));
}

export type { PinPolicyOptions };
export { canonicalPolicies, canonicalPolicy, declaredPolicies, policiesFor, policyFor };
