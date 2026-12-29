import type { IsolatedLaunch } from "@seatd/protocol/isolation.types";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";

import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";

import { isolationReason } from "./seat-isolation.policy.ts";

import type { IsolationIdentity, LaunchProgram, Sandbox, Workspace } from "./seat-isolation.types.ts";
import { buildIsolatedEphemeralEnv } from "./seat-isolation-env.policy.ts";

import type { IsolationDeps, ResourceState } from "./seat-resource-state.service.ts";

interface Plan {
  readonly identity: IsolationIdentity;
  readonly cwd: AbsolutePath;
  readonly env: Readonly<Record<string, string>>;
}

function backend(
  deps: IsolationDeps,
  args: IsolatedLaunch,
  options: { readonly id: string },
): Workspace | Sandbox {
  if (args.mode === "ephemeral") {
    return deps.files.plan(options.id);
  }
  const profile = deps.profiles.get(args.profile ?? "");
  if (profile === undefined) {
    throw new Error("openshell_unavailable");
  }
  return {
    ...profile,
    mode: "openshell",
    sandboxName: `seatd-${options.id.slice("res_".length)}`,
    ownershipMarker: options.id,
  };
}
function plan(state: ResourceState, input: { seat: SeatName; args: IsolatedLaunch }): Plan {
  const { seat, args } = input;
  if (!state.canLaunch() || state.deps.declared(seat) || state.starting.has(seat)) {
    throw new Error("seat_unavailable");
  }
  const resourceId = `res_${state.deps.ids.token(RESOURCE_BYTES)}`;
  const spec = backend(state.deps, args, { id: resourceId });
  let path = "/";
  let env: Readonly<Record<string, string>> = {};
  if (spec.mode === "ephemeral") {
    path = `${spec.root}/workspace`;
    env = buildIsolatedEphemeralEnv(spec.root, {
      env: args.env,
      denylist: state.deps.denylist,
      path: state.deps.path,
      containmentVariables: state.deps.scopes.variables,
    });
  }
  const cwd = parseAbsolutePath(path);
  if (!cwd.ok) {
    throw new Error("invalid workspace");
  }
  const now = state.deps.clock.now();
  const profile: { profile?: string } = {};
  const identity: {
    resourceId: string;
    isolationMode: IsolatedLaunch["mode"];
    argv: readonly string[];
    profileName?: string;
  } = { resourceId, isolationMode: args.mode, argv: args.argv };
  if (args.profile !== undefined) {
    profile.profile = args.profile;
    identity.profileName = args.profile;
  }
  let configRevision = "1";
  if (spec.mode === "openshell") {
    ({ configRevision } = spec);
  }
  // Planning fixes the environment and backend but owns neither the seat name nor a ledger row.
  state.plans.set(identity, {
    resourceId,
    launchSeat: seat,
    currentSeat: seat,
    mode: args.mode,
    ...profile,
    configRevision,
    pinnedBackendSpec: spec,
    lifecycleState: "reserved",
    cleanupStatus: "pending",
    createdAtMs: now,
    updatedAtMs: now,
    hasConfirmedProviderReadiness: false,
  });
  return { identity, cwd: cwd.value, env };
}
function reserve(
  state: ResourceState,
  input: { seat: SeatName; identity: IsolationIdentity; outputLog: AbsolutePath | undefined },
): void {
  const { seat, identity, outputLog } = input;
  const record = state.plans.get(identity);
  if (record === undefined || record.launchSeat !== seat || state.starting.has(seat) || !state.canLaunch()) {
    throw new Error("stale reservation");
  }
  state.plans.delete(identity);
  state.deps.ledger.reserve({ ...record, outputLog });
  state.controllers.set(identity.resourceId, new AbortController());
  state.starting.set(seat, identity.resourceId);
}
async function provision(state: ResourceState, identity: IsolationIdentity): Promise<void> {
  const id = identity.resourceId;
  const signal = state.signalOf(id);
  const spec = state.move(state.get(id), "provisioning").pinnedBackendSpec;
  try {
    if (spec.mode === "ephemeral") {
      state.deps.files.create(id, (workspace: Workspace) => {
        state.save({ ...state.get(id), pinnedBackendSpec: workspace });
      });
    } else {
      await state.deps.provider.preflight(spec, signal);
    }
    state.signalOf(id);
    state.move(state.get(id), "owned");
  } catch (error) {
    const record = state.get(id);
    if (spec.mode === "openshell") {
      state.move(record, "failed", { reason: isolationReason(error) });
    }
    throw error;
  }
}
function program(
  state: ResourceState,
  identity: IsolationIdentity,
  scope: ScopeName | undefined,
): LaunchProgram | undefined {
  const id = identity.resourceId;
  state.signalOf(id);
  const record = state.get(id);
  if (record.lifecycleState !== "owned" || scope === undefined) {
    throw new Error("scope_unconfirmed");
  }
  const spec = record.pinnedBackendSpec;
  let launch: LaunchProgram | undefined;
  if (spec.mode === "openshell") {
    launch = state.deps.provider.program(spec, identity.argv);
  }
  state.save({
    ...record,
    hasStartedLaunch: true,
    isHeldLaunch: state.deps.isHolderEnabled,
    holderInstance: state.deps.holderInstance(),
    containment: state.deps.scopes.containment,
    scopeName: scope,
  });
  return launch;
}

const RESOURCE_BYTES = 16;

export { plan, program, provision, reserve };
