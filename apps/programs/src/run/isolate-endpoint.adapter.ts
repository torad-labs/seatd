import type { Endpoint, Fields } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { programInput } from "@seatd/protocol/program-stdio";
import { envDenylistOf } from "@seatd/protocol/seatd-environment";
import { canonicalWorkspacePath, hostHomeDir } from "../adapters/host-files/confined-path.adapter.ts";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import { startConfinedOs } from "./confined-os.adapter.ts";
import { declaredReceipt } from "./endpoint-driver.policy.ts";
import { endpointAction, type Spec } from "./endpoint-identity.policy.ts";
import type { IsolateLive } from "./lifetime.types.ts";
import type { Checker } from "./reactions.service.ts";
import type { Binding, Receipt, Request } from "./reactions.types.ts";
import { digest, isSafeFieldKey, isStateFieldValue } from "./values.policy.ts";

const MAX_PREVIEW_BYTES = 2048;
const GRANT_KEY_LENGTH = 32;
const activeGrantKeys = new Map<string, Set<string>>();
/** Highest revoked epoch per scopeKey; epochs > revokedEpoch remain runnable after supersession. */
const revokedEpochByScope = new Map<string, number>();

function hasActiveIsolateTurn(scopeKey: string, epoch: number): boolean {
  return activeGrantKeys.has(epochBucketKey(scopeKey, epoch));
}

function epochBucketKey(scopeKey: string, epoch: number): string {
  return `${scopeKey}:${epoch}`;
}

function isEpochRevoked(scopeKey: string, epoch: number): boolean {
  const revokedUpTo = revokedEpochByScope.get(scopeKey);
  return revokedUpTo !== undefined && epoch <= revokedUpTo;
}

function trackGrantKey(scopeKey: string, epoch: number, grantKey: string): void {
  const bucket = epochBucketKey(scopeKey, epoch);
  let keys = activeGrantKeys.get(bucket);
  if (keys === undefined) {
    keys = new Set();
    activeGrantKeys.set(bucket, keys);
  }
  keys.add(grantKey);
}

/**
 * Revokes all active per-(epoch, operation) K3 broker grants issued under `scopeKey` up to `upToEpoch`.
 * Omit `upToEpoch` when retiring the entire run so no future epoch can execute under `scopeKey`.
 */
function revokeIsolateScope(scopeKey: string, broker: Broker, upToEpoch?: number): void {
  const ceiling = upToEpoch ?? Number.POSITIVE_INFINITY;
  const previous = revokedEpochByScope.get(scopeKey) ?? 0;
  if (ceiling > previous) {
    revokedEpochByScope.set(scopeKey, ceiling);
  }
  const prefix = `${scopeKey}:`;
  for (const [bucket, keys] of [...activeGrantKeys.entries()]) {
    if (bucket.startsWith(prefix)) {
      const epoch = Number(bucket.slice(prefix.length));
      if (epoch <= ceiling) {
        activeGrantKeys.delete(bucket);
        for (const grantKey of keys) {
          broker.revoke(grantKey);
        }
      }
    }
  }
}

interface IsolateCheckerOptions {
  readonly root: string;
  readonly broker: Broker;
  readonly endpoint: Endpoint;
  readonly capId?: string;
  readonly live: IsolateLive;
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** Per-run isolated workspace path when `endpoint.template.workspace === "isolated"`. */
  readonly isolatedWorkspace?: string;
}

function parseJsonArtifactFields(artifact: { readonly kind: string; readonly content: string }): {
  readonly outcome?: string;
  readonly extra?: Record<string, Fields[string]>;
} {
  if (artifact.kind !== "json") {
    return {};
  }
  const parsed: JsonValue = JSON.parse(artifact.content);
  if (!isJsonObjectValue(parsed)) {
    return {};
  }
  let outcome: string | undefined;
  if (typeof parsed.outcome === "string" && isSafeFieldKey(parsed.outcome)) {
    ({ outcome } = parsed);
  }
  let source = parsed;
  if (isJsonObjectValue(parsed.fields)) {
    source = parsed.fields;
  }
  const extra: Record<string, Fields[string]> = {};
  for (const [key, value] of Object.entries(source)) {
    if (isSafeFieldKey(key) && isStateFieldValue(value)) {
      extra[key] = value;
    }
  }
  return { ...(outcome !== undefined && { outcome }), extra };
}

function buildArtifactReceipt(
  request: Request,
  artifact: { readonly id: string; readonly content: string; readonly digest: string; readonly kind: string },
): Receipt {
  const parsed = parseJsonArtifactFields(artifact);
  const fields: Record<string, Fields[string]> = {
    ...parsed.extra,
    artifactId: artifact.id,
    digest: artifact.digest,
    kind: artifact.kind,
    content: artifact.content.slice(0, MAX_PREVIEW_BYTES),
  };
  return {
    request,
    application: `artifact:${artifact.id}`,
    outcome: parsed.outcome ?? "check.passed",
    fields,
    ...(request.ticket && { served: request.ticket.revision }),
  };
}

function deniedPathsFor(root: string, endpoint: Endpoint): readonly string[] {
  if (endpoint.confinement?.provider === "isolate" && endpoint.confinement.deniedPaths !== undefined) {
    return [root, ...endpoint.confinement.deniedPaths];
  }
  return [root];
}

function resolveLaunchWorkspace(
  endpoint: Endpoint,
  isolatedWorkspace: string | undefined,
): { readonly workspace: string } {
  if (isolatedWorkspace === undefined) {
    return { workspace: endpoint.template.cwd };
  }
  const baseCwd = canonicalWorkspacePath(endpoint.template.cwd);
  const argvReferencesBase = endpoint.template.argv
    .slice(1)
    .some((arg) => arg.startsWith(`${baseCwd}/`) || arg.startsWith(`${endpoint.template.cwd}/`));
  if (argvReferencesBase) {
    return { workspace: endpoint.template.cwd };
  }
  return { workspace: isolatedWorkspace };
}

function invocation(
  spec: Pick<Spec, "endpoint" | "capId">,
  request: Request,
): {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
} {
  const { endpoint } = spec;
  const { argv, io } = endpoint.template;
  if (io !== "stdio") {
    return { argv };
  }
  const deny = envDenylistOf(Bun.env);
  if (!deny.ok) {
    throw new Error(deny.error);
  }
  const body: JsonValue = JSON.parse(request.payload);
  if (!isJsonObjectValue(body)) {
    throw new Error("Expected structured action input");
  }
  const mapping = endpoint.stdio?.[endpointAction(spec, request.action)];
  const input = programInput(mapping ?? {}, body.arguments ?? {}, deny.value);
  return { ...input, argv: [...argv, ...input.argv] };
}

/** The receipt of an artifact this operation already committed. Revocation does not withdraw it. */
function recorded(options: IsolateCheckerOptions, request: Request): Receipt | undefined {
  const opId = digest([request.run, request.operation]);
  const artifact = options.broker.grants.boundArtifact(request.run, opId);
  return artifact && declaredReceipt(options, buildArtifactReceipt(request, artifact));
}

async function runIsolatedRequest(
  options: IsolateCheckerOptions,
  request: Request,
): Promise<Receipt | undefined> {
  const { root, broker, endpoint, live, deadline, signal } = options;
  const prior = recorded(options, request);
  if (prior !== undefined) {
    return prior;
  }
  if (signal.aborted || isEpochRevoked(live.launchKey, live.epoch)) {
    return undefined;
  }
  const command = invocation(options, request);
  const opId = digest([request.run, request.operation]);
  const grantKey = digest([live.launchKey, String(live.epoch), opId]).slice(0, GRANT_KEY_LENGTH);
  trackGrantKey(live.launchKey, live.epoch, grantKey);
  let onAbort: (() => void) | undefined;
  try {
    const hostHome = hostHomeDir();
    const launchDir = resolveLaunchWorkspace(endpoint, options.isolatedWorkspace);
    const session = await startConfinedOs(broker, {
      binding: {
        run: request.run,
        realm: live.binding.realm.id,
        launchKey: grantKey,
        epoch: live.epoch,
        action: request.action,
        operationId: opId,
        deadlineMs: deadline,
      },
      launch: {
        ...command,
        ...launchDir,
        deniedPaths: deniedPathsFor(root, endpoint),
        ...(endpoint.confinement?.provider === "isolate" &&
          endpoint.confinement.readOnlyPaths !== undefined && {
            readOnlyPaths: endpoint.confinement.readOnlyPaths,
          }),
        homeDir: hostHome,
        timeoutMs: Math.max(1, deadline - Date.now()),
      },
    });
    onAbort = (): void => session.revoke();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted || isEpochRevoked(live.launchKey, live.epoch)) {
      session.revoke();
      await session.done;
      return undefined;
    }
    const result = await session.done;
    if (result.artifact === undefined) {
      return undefined;
    }
    return declaredReceipt(options, buildArtifactReceipt(request, result.artifact));
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
    const bucket = epochBucketKey(live.launchKey, live.epoch);
    const keys = activeGrantKeys.get(bucket);
    keys?.delete(grantKey);
    if (keys?.size === 0) {
      activeGrantKeys.delete(bucket);
    }
    broker.revoke(grantKey);
  }
}

/**
 * Wires `endpoint.confinement.provider === "isolate"` directly to K3 OS confinement (`startConfinedOs`)
 * with `(run, realm, launchKey, epoch)`-bound `SEATD_BROKER_FD` and immediate broker revocation on abort/retire.
 */
function isolateChecker(options: IsolateCheckerOptions): Checker {
  const { live, signal } = options;
  return {
    current(): Binding | undefined {
      if (signal.aborted || isEpochRevoked(live.launchKey, live.epoch)) {
        return undefined;
      }
      return live.binding;
    },
    send: (request: Request): Promise<Receipt | undefined> => runIsolatedRequest(options, request),
    lookup: (request: Request): Promise<Receipt | undefined> => Promise.resolve(recorded(options, request)),
  };
}

export type { IsolateCheckerOptions };
export { hasActiveIsolateTurn, isolateChecker, revokeIsolateScope };
