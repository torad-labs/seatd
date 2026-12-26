import { normalizeAbsolutePath } from "@seatd/host/confinement.port";
import type { EndpointCapability } from "@seatd/workflow/capabilities";
import type { Endpoint } from "@seatd/workflow/reactions";
import { canonicalWorkspacePath } from "../adapters/host-files/confined-path.adapter.ts";
import { deterministicUuidV4 } from "./cluster-order.policy.ts";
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
      isIsolated: true,
    };
  }
  return {
    workspacePath: base,
    environmentId: deterministicUuidV4(["workspace", base]),
    isIsolated: false,
  };
}

function endpointWithWorkspace(endpoint: Endpoint, workspacePath: string): Endpoint {
  if (endpoint.template.cwd === workspacePath) {
    return endpoint;
  }
  return { ...endpoint, template: { ...endpoint.template, cwd: workspacePath } };
}

export { canonicalEnvironmentId, canonicalWorkspace, endpointWithWorkspace, resolveCapWorkspace };
