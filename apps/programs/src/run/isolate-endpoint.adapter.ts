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
          broker.revokeGrant(grantKey);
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

async function runIsolatedRequest(
  options: IsolateCheckerOptions,
  receipts: Map<string, Receipt>,
  request: Request,
): Promise<Receipt | undefined> {
  const { root, broker, endpoint, live, deadline, signal } = options;
  const prior = receipts.get(request.operation);
  if (prior !== undefined) {
    return prior;
  }
  const opId = digest([request.run, request.operation]);
  const existing = broker.boundArtifact(request.run, opId);
  if (existing !== undefined) {
    const receipt = declaredReceipt(options, buildArtifactReceipt(request, existing));
    receipts.set(request.operation, receipt);
    return receipt;
  }
  if (signal.aborted || isEpochRevoked(live.launchKey, live.epoch)) {
    return undefined;
  }
  const command = invocation(options, request);
  const grantKey = digest([live.launchKey, String(live.epoch), opId]).slice(0, GRANT_KEY_LENGTH);
  trackGrantKey(live.launchKey, live.epoch, grantKey);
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
      homeDir: hostHome,
      timeoutMs: Math.max(1, deadline - Date.now()),
    },
  });
  const onAbort = (): void => session.revoke();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted || isEpochRevoked(live.launchKey, live.epoch)) {
      session.revoke();
      await session.done;
      return undefined;
    }
    const result = await session.done;
    if (result.artifact === undefined) {
      return undefined;
    }
    const receipt = declaredReceipt(options, buildArtifactReceipt(request, result.artifact));
    receipts.set(request.operation, receipt);
    return receipt;
  } finally {
    signal.removeEventListener("abort", onAbort);
    broker.revokeGrant(grantKey);
  }
}

/**
 * Wires `endpoint.confinement.provider === "isolate"` directly to K3 OS confinement (`startConfinedOs`)
 * with `(run, realm, launchKey, epoch)`-bound `SEATD_BROKER_FD` and immediate broker revocation on abort/retire.
 */
function isolateChecker(options: IsolateCheckerOptions): Checker {
  const { broker, live, signal } = options;
  const receipts = new Map<string, Receipt>();

  return {
    current(): Binding | undefined {
      if (
        signal.aborted ||
        isEpochRevoked(live.launchKey, live.epoch) ||
        broker.boundStatus(live.launchKey)?.isRevoked === true
      ) {
        return undefined;
      }
      return live.binding;
    },
    send: (request: Request): Promise<Receipt | undefined> => runIsolatedRequest(options, receipts, request),
    lookup(request: Request): Promise<Receipt | undefined> {
      const prior = receipts.get(request.operation);
      if (prior !== undefined) {
        return Promise.resolve(prior);
      }
      const opId = digest([request.run, request.operation]);
      const existing = broker.boundArtifact(request.run, opId);
      if (existing !== undefined) {
        const receipt = declaredReceipt(options, buildArtifactReceipt(request, existing));
        receipts.set(request.operation, receipt);
        return Promise.resolve(receipt);
      }
      return Promise.resolve(undefined);
    },
  };
}

export type { IsolateCheckerOptions };
export { isolateChecker, revokeIsolateScope };
