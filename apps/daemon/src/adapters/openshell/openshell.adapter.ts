import type { IsolationFiles, OpenShell } from "#features/seats/seat-isolation.port.ts";
import type { LaunchProgram, ProviderObservation, Sandbox } from "#features/seats/seat-isolation.types.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { type Control, command, environment, type Reply } from "./control.ts";

const PHASES = new Set([
  "Provisioning",
  "Ready",
  "Starting",
  "Stopping",
  "Stopped",
  "Completed",
  "Error",
  "Deleting",
  "Suspending",
  "Suspended",
]);
const SECOND = 1000;
const POLL_MS = 150;
const ABSENT =
  /^(?:Error:\s*)?(?:×\s*)?status: (?:NotFound|The requested entity was not found), message: "sandbox not found"(?:, details: .*|, metadata: .*)?$/u;

function selectors(spec: Sandbox): string[] {
  return ["--gateway", spec.gateway, "--workspace", spec.workspace, "sandbox"];
}
function json(reply: Reply): Readonly<Record<string, unknown>> {
  if (reply.code !== 0) {
    throw new Error("provider_unavailable");
  }
  const parsed: unknown = JSON.parse(reply.stdout);
  if (!isJsonRecord(parsed)) {
    throw new Error("malformed_provider_reply");
  }
  return parsed;
}
async function authenticate(control: Control): Promise<void> {
  const { gateway } = control.spec;
  const status = json(await command(control, ["--gateway", gateway, "status", "-o", "json"]));
  if (!isJsonRecord(status.authentication)) {
    throw new Error("gateway_not_authenticated");
  }
  const auth = status.authentication.status;
  if (
    status.status !== "connected" ||
    (auth !== "authenticated" && auth !== "not_required") ||
    (status.gateway !== undefined && status.gateway !== gateway)
  ) {
    throw new Error("gateway_not_authenticated");
  }
}
function isAbsent(reply: Reply): boolean {
  if (reply.code === 0) {
    return false;
  }
  const diagnostic = reply.stderr.trim() || reply.stdout.trim();
  if (ABSENT.test(diagnostic.replace(/\s+/gu, " "))) {
    return true;
  }
  if (!diagnostic.startsWith("{")) {
    return false;
  }
  try {
    const failure: unknown = JSON.parse(diagnostic);
    return isJsonRecord(failure) && failure.code === "NOT_FOUND" && failure.message === "sandbox not found";
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}
function observation(spec: Sandbox, reply: Reply): ProviderObservation {
  const value = json(reply);
  const { id, phase, labels, provisioning } = value;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    value.workspace !== spec.workspace ||
    value.name !== spec.sandboxName ||
    !isJsonRecord(labels) ||
    labels["seatd.resource-id"] !== spec.ownershipMarker ||
    labels["seatd.managed-by"] !== "seatd" ||
    (spec.remoteObjectId !== undefined && id !== spec.remoteObjectId)
  ) {
    throw new Error("ownership_mismatch");
  }
  if (typeof phase !== "string" || !PHASES.has(phase)) {
    throw new Error("unknown_phase");
  }
  if (provisioning !== undefined && provisioning !== null && !isJsonRecord(provisioning)) {
    throw new Error("invalid_provisioning");
  }
  const pending = provisioning?.driver_operation_pending;
  if (pending !== undefined && typeof pending !== "boolean") {
    throw new Error("invalid_provisioning");
  }
  const admission = value.configuration_admission;
  const hasCleanupError =
    provisioning?.cleanup_error !== undefined &&
    provisioning.cleanup_error !== null &&
    provisioning.cleanup_error !== "";
  return {
    id,
    phase,
    isReady:
      phase === "Ready" &&
      isJsonRecord(admission) &&
      admission.state === "accepted" &&
      pending !== true &&
      !hasCleanupError,
    isPending: pending === true,
    hasCleanupError,
  };
}
async function get(control: Control): Promise<ProviderObservation | undefined> {
  const { spec } = control;
  const reply = await command(control, [...selectors(spec), "get", spec.sandboxName, "-o", "json"]);
  if (isAbsent(reply)) {
    return;
  }
  return observation(spec, reply);
}

function program(spec: Sandbox, argv: readonly string[]): LaunchProgram {
  return {
    executable: spec.executable,
    env: environment(spec),
    args: [
      ...selectors(spec),
      "create",
      "--name",
      spec.sandboxName,
      "--from",
      spec.image,
      "--policy",
      spec.policy,
      "--no-auto-providers",
      "--restart-policy",
      "never",
      "--no-create-retry",
      "--tty",
      "--timeout",
      String(spec.provisionTimeoutSeconds),
      "--label",
      `seatd.resource-id=${spec.ownershipMarker}`,
      "--label",
      "seatd.managed-by=seatd",
      "--",
      ...argv,
    ],
  };
}
async function preflight(spec: Sandbox, signal: AbortSignal): Promise<void> {
  const control = { spec, signal, deadline: performance.now() + spec.provisionTimeoutSeconds * SECOND };
  await authenticate(control);
  const gateway = json(await command(control, ["--gateway", spec.gateway, "gateway", "info", "-o", "json"]));
  if (
    (gateway.status ?? gateway.health) !== "healthy" ||
    (gateway.gateway !== undefined && gateway.gateway !== spec.gateway)
  ) {
    throw new Error("gateway_unhealthy");
  }
  const lint = await command(control, ["policy", "lint", spec.policy]);
  if (lint.code !== 0) {
    throw new Error("policy_lint_failed");
  }
  const lookup = await command(control, [...selectors(spec), "get", spec.sandboxName, "-o", "json"]);
  if (lookup.code === 0) {
    throw new Error("name_collision");
  }
  if (!isAbsent(lookup)) {
    throw new Error("absence_unconfirmed");
  }
}
function requireSafeDeletion(found: ProviderObservation): void {
  // The driver's in-flight operation may itself be the deletion we need to observe.
  if (found.phase !== "Deleting" && found.isPending) {
    throw new Error("driver_operation_pending");
  }
  if (found.hasCleanupError) {
    throw new Error("cleanup_error");
  }
}
function teardown(spec: Sandbox): Control {
  return { spec, deadline: performance.now() + spec.teardownTimeoutSeconds * SECOND };
}
async function remove(spec: Sandbox, beforeDelete: () => void): Promise<void> {
  const control = teardown(spec);
  await authenticate(control);
  const found = await get(control);
  if (found === undefined) {
    throw new Error("absence_unconfirmed");
  }
  requireSafeDeletion(found);
  if (spec.remoteObjectId !== found.id) {
    throw new Error("ownership_mismatch");
  }
  if (found.phase !== "Deleting") {
    beforeDelete();
    const deleted = await command(control, [...selectors(spec), "delete", spec.sandboxName]);
    if (deleted.code !== 0) {
      throw new Error("delete_failed");
    }
  }
  return verifyDeletion(control);
}
async function verifyDeletion(control: Control): Promise<void> {
  if (performance.now() < control.deadline) {
    await authenticate(control);
    const after = await get(control);
    if (after === undefined) {
      return;
    }
    requireSafeDeletion(after);
    if (after.phase !== "Deleting") {
      throw new Error("sandbox_remains");
    }
    await Bun.sleep(Math.max(0, Math.min(POLL_MS, control.deadline - performance.now())));
    return verifyDeletion(control);
  }
  throw new Error("deletion_unconfirmed");
}

export function openShell(files: IsolationFiles): OpenShell {
  return {
    async preflight(spec: Sandbox, signal: AbortSignal): Promise<void> {
      files.executable(spec.executable);
      if (files.policy(spec.policy).hash !== spec.policyHash) {
        throw new Error("policy_changed");
      }
      await preflight(spec, signal);
    },
    program(spec: Sandbox, argv: readonly string[]): LaunchProgram {
      files.executable(spec.executable);
      if (files.policy(spec.policy).hash !== spec.policyHash) {
        throw new Error("policy_changed");
      }
      return program(spec, argv);
    },
    async inspect(spec: Sandbox): Promise<ProviderObservation | undefined> {
      files.executable(spec.executable);
      const control = teardown(spec);
      await authenticate(control);
      return get(control);
    },
    remove(spec: Sandbox, beforeDelete: () => void): Promise<void> {
      files.executable(spec.executable);
      return remove(spec, beforeDelete);
    },
    verifyDeletion(spec: Sandbox): Promise<void> {
      files.executable(spec.executable);
      return verifyDeletion(teardown(spec));
    },
  };
}
