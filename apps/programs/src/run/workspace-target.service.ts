import { normalizeAbsolutePath } from "@seatd/host/confinement.port";
import type { EndpointCapability } from "@seatd/program/capabilities";
import type { Endpoint } from "@seatd/program/reactions";
import { canonicalWorkspacePath } from "../adapters/host-files/confined-path.adapter.ts";
import { capLaunchKey, deterministicUuidV4 } from "./cluster-order.policy.ts";
import type { Spec } from "./endpoint-identity.policy.ts";
import type { Lifetime } from "./lifetime.types.ts";
import { digest } from "./values.policy.ts";

const ISOLATED_HASH_LENGTH = 24;

/**
 * Computes the canonical workspace path and attempt-lease environment ID from the real filesystem path alone
 * (never including `cap.id`), so two programs naming the same workspace contend on the same lock/lease.
 */
function canonicalWorkspace(cwd: string): { readonly workspacePath: string; readonly environmentId: string } {
  const workspacePath = canonicalWorkspacePath(normalizeAbsolutePath(cwd));
  return { workspacePath, environmentId: deterministicUuidV4(["workspace", workspacePath]) };
}

function canonicalEnvironmentId(cwd: string): string {
  return canonicalWorkspace(cwd).environmentId;
}

/**
 * Resolves the effective workspace path and attempt-lease environment ID for an endpoint capability.
 * - `workspace: "shared"` keys both `workspace_locks` and daemon `attempt-leases` on the canonical `template.cwd`.
 * - `workspace: "isolated"` derives a deterministic per-(run, capId) subdirectory under `<base>/.seatd-isolated/<hash>`
 *   so concurrent slots neither mutate each other's files nor self-lock on the static `template.cwd`.
 * A pinned wasm module launches from the program root, so `isIsolated` asks for no folder of its own.
 */
function resolveCapWorkspace(
  cap: EndpointCapability,
  run: string,
): { readonly workspacePath: string; readonly environmentId: string; readonly isIsolated: boolean } {
  const base = canonicalWorkspacePath(normalizeAbsolutePath(cap.endpoint.template.cwd));
  if (cap.endpoint.template.workspace === "isolated") {
    const slotHash = digest(["isolated-workspace", run, cap.id]).slice(0, ISOLATED_HASH_LENGTH);
    let root = `${base}/.seatd-isolated`;
    if (base === "/") {
      root = "/.seatd-isolated";
    }
    const workspacePath = `${root}/${slotHash}`;
    return {
      workspacePath,
      environmentId: deterministicUuidV4(["workspace", workspacePath]),
      isIsolated: cap.endpoint.confinement?.provider !== "wasm-v1",
    };
  }
  return {
    workspacePath: base,
    environmentId: deterministicUuidV4(["workspace", base]),
    isIsolated: false,
  };
}

/** Whether another capability of the run launches the same endpoint, so the run's one session cannot serve both. */
function isEndpointShared(row: Lifetime, cap: EndpointCapability): boolean {
  return (row.plan.caps ?? []).some(
    (other) =>
      other.id !== cap.id &&
      other.kind !== "service" &&
      other.kind !== "daemon-stream" &&
      other.kind !== "terminal" &&
      other.endpoint.template.id === cap.endpoint.template.id,
  );
}

function endpointSpecFor(row: Lifetime, cap: EndpointCapability, deadline?: number): Spec {
  return {
    run: row.run,
    key: capLaunchKey(row.key, cap.id),
    capId: cap.id,
    endpoint: endpointWithWorkspace(cap.endpoint, resolveCapWorkspace(cap, row.run).workspacePath),
    deadline: deadline ?? row.started + row.plan.objective.timeoutMs,
    ...(isEndpointShared(row, cap) && { sessionRun: `${row.run}:${cap.id}` }),
  };
}

function endpointWithWorkspace(endpoint: Endpoint, workspacePath: string): Endpoint {
  if (endpoint.template.cwd === workspacePath) {
    return endpoint;
  }
  return { ...endpoint, template: { ...endpoint.template, cwd: workspacePath } };
}

export {
  canonicalEnvironmentId,
  canonicalWorkspace,
  endpointSpecFor,
  endpointWithWorkspace,
  resolveCapWorkspace,
};
