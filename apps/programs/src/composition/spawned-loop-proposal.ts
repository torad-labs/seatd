import type { RealmPolicy, ServiceCapability } from "@seatd/program/capabilities";
import {
  type Batch,
  compileProgram,
  deriveObjective,
  type Fields,
  type ProgramPlan,
  type Source,
  verifyBatch,
  verifyReactions,
} from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { type BatchRecord, summary as batchSummaryOf } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { SpawnedLoopRecord } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import { requireExecutables } from "../control/native-preflight.adapter.ts";
import { requireBoundServices, requireFit } from "../control/program-frames.policy.ts";
import { checkChildGrants, checkMemberGrants } from "../run/attachment-realm.policy.ts";
import { resolveCapabilityAction } from "../run/cluster-order.policy.ts";
import type { Cut, Receipt, Request } from "../run/reactions.types.ts";
import { digest } from "../run/values.policy.ts";
import { IDENTIFIER } from "./program-router.ts";

const GENERATED_ID_HEX_LENGTH = 20;

function errorReasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
    return `${error}`;
  }
  return "subprogram proposal rejected";
}

function decodeRequestArguments(request: Request): Readonly<Record<string, JsonValue>> {
  const parsed: JsonValue = JSON.parse(request.payload);
  if (isJsonObjectValue(parsed) && isJsonObjectValue(parsed.arguments)) {
    return parsed.arguments;
  }
  return {};
}

function readStringField(args: Readonly<Record<string, JsonValue>>, key: string): string {
  const value = args[key];
  if (typeof value === "string") {
    return value;
  }
  return "";
}

function resolveChildRunId(
  rawId: string,
  fallbackPrefix: string,
  options: { readonly parentRun: string; readonly operation: string },
): string {
  const trimmed = rawId.trim();
  let resolved = `${fallbackPrefix}-${digest([options.parentRun, options.operation]).slice(0, GENERATED_ID_HEX_LENGTH)}`;
  if (trimmed.length > 0) {
    resolved = trimmed;
  }
  if (!IDENTIFIER.test(resolved)) {
    throw new Error(`Invalid subprogram run ID ${resolved}`);
  }
  return resolved;
}

function ownerRealmPolicyOf(
  parentPlan: ProgramPlan,
  actionName: string,
): {
  readonly id: string;
  readonly realmPolicy?: RealmPolicy;
} {
  const routed = resolveCapabilityAction(parentPlan.caps ?? [], actionName);
  const ownerCap = routed?.capability;
  let ownerPolicy: RealmPolicy | undefined;
  if (ownerCap !== undefined && ownerCap.kind !== "daemon-stream") {
    ownerPolicy = ownerCap.endpoint?.template.realmPolicy;
  }
  return {
    id: ownerCap?.id ?? "subprogram",
    ...(ownerPolicy !== undefined && { realmPolicy: ownerPolicy }),
  };
}

function compileSubprogramProposal(
  parentPlan: ProgramPlan,
  options: { readonly request: Request; readonly rawProposal: string; readonly rawBatch: string },
): { readonly plan: ProgramPlan; readonly batch?: Batch } {
  const candidate: JsonValue = JSON.parse(options.rawProposal);
  if (!isJsonObjectValue(candidate)) {
    throw new Error("Expected a data-only subprogram proposal");
  }
  let plan: ProgramPlan;
  if (candidate.version === undefined) {
    const source: Source = JSON.parse(JSON.stringify(candidate));
    plan = compileProgram(source, deriveObjective(source));
  } else {
    if (!isJsonObjectValue(candidate.objective)) {
      throw new Error("Expected subprogram plan objective");
    }
    plan = verifyReactions(candidate, JSON.parse(JSON.stringify(candidate.objective)));
  }
  requireFit(plan);
  requireBoundServices(plan);
  checkMemberGrants(plan);
  checkChildGrants(parentPlan.objective, ownerRealmPolicyOf(parentPlan, options.request.action), plan);
  requireExecutables(plan.objective);
  if (options.rawBatch.trim().length === 0) {
    return { plan };
  }
  const verified = verifyBatch(plan, JSON.parse(options.rawBatch));
  return {
    plan,
    batch: {
      ...verified,
      completion: verified.completion ?? {},
    },
  };
}

function collectServiceCapabilities(records: readonly SpawnedLoopRecord[]): ServiceCapability[] {
  const byProviderId = new Map<string, ServiceCapability>();
  for (const record of records) {
    for (const cap of record.plan.caps ?? []) {
      if (cap.kind === "service" && cap.endpoint !== undefined) {
        const providerId = cap.serviceId ?? cap.id;
        if (!byProviderId.has(providerId)) {
          byProviderId.set(providerId, cap);
        }
      }
    }
  }
  return [...byProviderId.values()];
}

function buildSingleSummaryFields(
  childRunId: string,
  options: { readonly row: Lifetime | undefined; readonly cut: Cut | undefined },
): Fields {
  let fallbackDisposition = "unknown";
  if (options.row?.cancelled === true) {
    fallbackDisposition = "cancelled";
  }
  const disposition = options.cut?.disposition ?? fallbackDisposition;
  let success = 0;
  if (disposition === "success" || disposition === "graduated") {
    success = 1;
  }
  let loss = 0;
  if (disposition === "failure") {
    loss = 1;
  }
  return {
    childRunId,
    disposition,
    batchStatus: "single",
    success,
    loss,
    valuesJson: JSON.stringify(options.cut?.values ?? {}),
  };
}

function buildBatchSummaryFields(childRunId: string, record: BatchRecord | undefined): Fields {
  if (record === undefined) {
    return {
      childRunId,
      disposition: "unknown",
      batchStatus: "unknown",
      success: 0,
      loss: 0,
      valuesJson: "{}",
    };
  }
  const view = batchSummaryOf(record);
  return {
    childRunId,
    disposition: view.status,
    batchStatus: view.status,
    success: view.counts.success,
    loss: view.counts.loss,
    valuesJson: JSON.stringify(view.counts),
  };
}

function buildSubprogramReceipt(
  request: Request,
  outcome: string,
  options: { readonly childRunId: string; readonly fields: Fields },
): Receipt {
  return {
    request,
    application: `subprogram:${options.childRunId}`,
    outcome,
    fields: options.fields,
  };
}

export {
  buildBatchSummaryFields,
  buildSingleSummaryFields,
  buildSubprogramReceipt,
  collectServiceCapabilities,
  compileSubprogramProposal,
  decodeRequestArguments,
  errorReasonOf,
  readStringField,
  resolveChildRunId,
};
