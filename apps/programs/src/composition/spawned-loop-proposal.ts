import { type ServiceCapability, SUBPROGRAM_ADAPTER } from "@seatd/program/capabilities";
import {
  type Batch,
  compileOpenTopologySource,
  compileProgram,
  type ExtensionPort,
  type Fields,
  type ProgramPlan,
  type Source,
  verifyBatch,
  verifyLink,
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

interface CompiledSubprogramProposal {
  readonly plan: ProgramPlan;
  readonly port: ExtensionPort;
  readonly batch?: Batch;
}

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
  const suffix = digest([options.parentRun, options.operation]).slice(0, GENERATED_ID_HEX_LENGTH);
  let resolved = `${fallbackPrefix}-${suffix}`;
  if (trimmed.length > 0) {
    resolved = trimmed;
  }
  if (!IDENTIFIER.test(resolved)) {
    throw new Error(`Invalid subprogram run ID ${resolved}`);
  }
  return resolved;
}

function subprogramPortOf(parentPlan: ProgramPlan, actionName: string): ExtensionPort {
  const routed = resolveCapabilityAction(parentPlan.caps ?? [], actionName);
  const ownerCap = routed?.capability;
  if (
    ownerCap === undefined ||
    ownerCap.kind !== "pipe-tool" ||
    ownerCap.endpoint.catalog.adapter !== SUBPROGRAM_ADAPTER
  ) {
    throw new Error(`Action ${actionName} is not owned by a subprogram capability`);
  }
  const port = parentPlan.objective.extension?.ports.find((entry) => entry.id === ownerCap.id);
  if (port === undefined) {
    throw new Error(`Subprogram capability ${ownerCap.id} has no extension port grant`);
  }
  return port;
}

function compileCandidateAgainstPort(candidate: Record<string, JsonValue>, port: ExtensionPort): ProgramPlan {
  if (candidate.version !== undefined) {
    return JSON.parse(JSON.stringify(candidate));
  }
  if (port.isOpenTopology === true) {
    return compileOpenTopologySource(candidate, port);
  }
  const source: Source = JSON.parse(JSON.stringify(candidate));
  return compileProgram(source, port.child);
}

function compileSubprogramProposal(
  parentPlan: ProgramPlan,
  options: { readonly request: Request; readonly rawProposal: string; readonly rawBatch: string },
): CompiledSubprogramProposal {
  const port = subprogramPortOf(parentPlan, options.request.action);
  const candidate: JsonValue = JSON.parse(options.rawProposal);
  if (!isJsonObjectValue(candidate)) {
    throw new Error("Expected a data-only subprogram proposal");
  }
  const candidatePlan = compileCandidateAgainstPort(candidate, port);
  const plan = verifyLink(parentPlan, port.id, candidatePlan);
  requireFit(plan);
  requireBoundServices(plan);
  checkMemberGrants(plan);
  checkChildGrants(parentPlan.objective, port, plan);
  requireExecutables(plan.objective);
  if (options.rawBatch.trim().length === 0) {
    return { plan, port };
  }
  const verified = verifyBatch(plan, JSON.parse(options.rawBatch));
  return {
    plan,
    port,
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
  const disposition = options.cut?.pendingDisposition ?? options.cut?.disposition ?? fallbackDisposition;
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

export type { CompiledSubprogramProposal };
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
