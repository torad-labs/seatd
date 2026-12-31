import { type ServiceCapability, SUBPROGRAM_ADAPTER } from "@seatd/program/capabilities";
import {
  type Batch,
  type ExtensionPort,
  type Fields,
  type ProgramPlan,
  verifyBatch,
  verifyLink,
} from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { type BatchRecord, summary as batchSummaryOf } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { compileCandidatePlan } from "../adapters/sqlite/link-proposal.sqlite.ts";
import type { SpawnedLoopRecord } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import { requireExecutables } from "../control/native-preflight.adapter.ts";
import { requireBoundServices, requireFit } from "../control/program-frames.policy.ts";
import { checkChildGrants, checkMemberGrants } from "../run/attachment-realm.policy.ts";
import { resolveCapabilityAction } from "../run/cluster-order.policy.ts";
import {
  applyInitialOverrides,
  type PrecompiledProposalInput,
  unwrapProposalInput,
} from "../run/proposal-envelope.policy.ts";
import { precompileSubprogramTsProposal } from "../run/proposal-typescript.adapter.ts";
import type { Cut, Receipt, Request } from "../run/reactions.types.ts";
import { digest } from "../run/values.policy.ts";

const GENERATED_ID_HEX_LENGTH = 20;

interface CompiledSubprogramProposal {
  readonly plan: ProgramPlan;
  readonly port: ExtensionPort;
  readonly batch?: Batch;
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
  if (trimmed.length > 0) {
    return trimmed;
  }
  const suffix = digest([options.parentRun, options.operation]).slice(0, GENERATED_ID_HEX_LENGTH);
  return `${fallbackPrefix}-${suffix}`;
}

function findSubprogramPort(parentPlan: ProgramPlan, actionName: string): ExtensionPort | undefined {
  const routed = resolveCapabilityAction(parentPlan.caps ?? [], actionName);
  const ownerCap = routed?.capability;
  if (
    ownerCap === undefined ||
    ownerCap.kind !== "pipe-tool" ||
    ownerCap.endpoint.catalog.adapter !== SUBPROGRAM_ADAPTER
  ) {
    return undefined;
  }
  return parentPlan.objective.extension?.ports.find((entry) => entry.id === ownerCap.id);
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

async function prepareSubprogramTsProposal(
  parentPlan: ProgramPlan,
  options: {
    readonly root: string;
    readonly request: Request;
    readonly rawProposal: string;
    readonly signal: AbortSignal;
  },
): Promise<PrecompiledProposalInput | undefined> {
  const port = findSubprogramPort(parentPlan, options.request.action);
  if (port === undefined) {
    return undefined;
  }
  return await precompileSubprogramTsProposal(options.rawProposal, {
    root: options.root,
    port,
    parentPlan,
    signal: options.signal,
  });
}

function compileSubprogramProposal(
  parentPlan: ProgramPlan,
  options: {
    readonly request: Request;
    readonly rawProposal: string;
    readonly rawBatch: string;
    readonly precompiled?: PrecompiledProposalInput;
  },
): CompiledSubprogramProposal {
  if (options.precompiled?.compileError !== undefined) {
    throw options.precompiled.compileError;
  }
  const port = subprogramPortOf(parentPlan, options.request.action);
  const unwrapped = unwrapProposalInput(options.rawProposal);
  const baseCandidate = options.precompiled?.compiledCandidate ?? unwrapped.candidate;
  if (!isJsonObjectValue(baseCandidate)) {
    throw new Error("Expected a data-only subprogram proposal");
  }
  const candidate = applyInitialOverrides(baseCandidate, unwrapped.initial);
  const candidatePlan = compileCandidatePlan(candidate, port);
  const plan = verifyLink(parentPlan, port.id, candidatePlan);
  requireFit(plan);
  requireBoundServices(plan);
  checkMemberGrants(plan);
  checkChildGrants(parentPlan.objective, port, plan);
  requireExecutables(plan.objective);
  const trimmedBatch = options.rawBatch.trim();
  const fallbackBatch = unwrapped.batch ?? options.precompiled?.batchFromTs ?? candidate.batch;
  if (trimmedBatch.length === 0 && (fallbackBatch === undefined || fallbackBatch === "")) {
    return { plan, port };
  }
  let parsedBatch: JsonValue = fallbackBatch ?? {};
  if (trimmedBatch.length > 0) {
    parsedBatch = JSON.parse(trimmedBatch);
  } else if (typeof parsedBatch === "string") {
    parsedBatch = JSON.parse(parsedBatch);
  }
  const verified = verifyBatch(plan, parsedBatch);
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

async function maybePrecompileLoopProposal(
  ctx: { readonly root: string; readonly loops: { read(id: string): SpawnedLoopRecord | undefined } },
  parentPlan: ProgramPlan,
  options: {
    readonly childRunId: string;
    readonly request: Request;
    readonly rawProposal: string;
    readonly signal: AbortSignal;
  },
): Promise<PrecompiledProposalInput | undefined> {
  if (ctx.loops.read(options.childRunId) !== undefined) {
    return undefined;
  }
  const result = await prepareSubprogramTsProposal(parentPlan, {
    root: ctx.root,
    request: options.request,
    rawProposal: options.rawProposal,
    signal: options.signal,
  });
  options.signal.throwIfAborted();
  return result;
}

export type { CompiledSubprogramProposal };
export {
  buildBatchSummaryFields,
  buildSingleSummaryFields,
  buildSubprogramReceipt,
  collectServiceCapabilities,
  compileSubprogramProposal,
  decodeRequestArguments,
  maybePrecompileLoopProposal,
  prepareSubprogramTsProposal,
  readStringField,
  resolveChildRunId,
};
