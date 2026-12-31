import {
  type Batch,
  type CheckObjective,
  type Controller,
  compileOpenTopologySource,
  compileProgram,
  inheritAutoSealedConfinement,
  mergedOpenSpecs,
  type ProgramPlan,
  type Source,
  type SpecMonitor,
  verifyBatch,
} from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  applyInitialOverrides,
  type PrecompiledProposalInput,
  unwrapProposalInput,
} from "../../run/proposal-envelope.policy.ts";
import type { Request } from "../../run/reactions.policy.ts";
import { digest } from "../../run/values.policy.ts";
import type { Broker } from "./broker.sqlite.ts";

interface CompiledProposal {
  readonly plan: ProgramPlan;
  readonly batch?: Batch;
  readonly subject?: string;
}

function brokerRecord(
  broker: Broker,
  request: Request,
  artifactId: string,
): {
  readonly proposal: JsonValue;
  readonly initial?: JsonValue;
  readonly batch?: JsonValue;
  readonly subject?: JsonValue;
} {
  const producer = request.attachment?.producer;
  if (producer === undefined || producer.length === 0) {
    throw new Error("No proposal-producing operation");
  }
  const operation = digest([request.run, producer]);
  const artifact = broker.grants.boundArtifact(request.run, operation);
  if (
    artifact?.kind !== "json" ||
    artifact.id !== artifactId ||
    artifact.digest !== Bun.SHA256.hash(artifact.content, "hex")
  ) {
    throw new Error("No matching committed proposal for this operation");
  }
  const record: JsonValue = JSON.parse(artifact.content);
  if (!isJsonObjectValue(record) || record.operation !== operation || record.proposal === undefined) {
    throw new Error("Wrong proposal operation");
  }
  return {
    proposal: record.proposal,
    ...(record.initial !== undefined && { initial: record.initial }),
    ...(record.batch !== undefined && { batch: record.batch }),
    ...(record.subject !== undefined && { subject: record.subject }),
  };
}

function parseJsonCandidate(raw: JsonValue): JsonValue {
  if (typeof raw === "string") {
    return JSON.parse(raw);
  }
  return raw;
}

function rebuildSourceWithSpecs(
  parsed: ProgramPlan,
  mergedSpecs: readonly SpecMonitor[] | undefined,
): Source {
  const { contract } = parsed.objective;
  return {
    name: parsed.name,
    ...(parsed.input !== undefined && { input: parsed.input }),
    ...(contract?.requiredReceipts !== undefined && { requiredReceipts: contract.requiredReceipts }),
    ...(contract?.members !== undefined && { members: contract.members }),
    ...(parsed.endpoint !== undefined && { endpoint: parsed.endpoint }),
    ...(parsed.caps !== undefined && { caps: parsed.caps }),
    ...(parsed.clusters !== undefined && { clusters: parsed.clusters }),
    ...(mergedSpecs !== undefined && { specs: mergedSpecs }),
    ...(parsed.scopes !== undefined && { scopes: parsed.scopes }),
    ...(parsed.schemas !== undefined && { schemas: parsed.schemas }),
    initial: parsed.initial ?? {},
    rules: Object.values(parsed.bank).filter((rule): rule is Controller => typeof rule.intent !== "string"),
    reducers: Object.values(parsed.reducers ?? {}),
  };
}

function rehydrateOpenCompiledPlan(
  candidate: JsonObject,
  sealedSpecs: readonly SpecMonitor[],
): ProgramPlan | undefined {
  if (sealedSpecs.length === 0 || !(Array.isArray(candidate.specs) && candidate.specs.length > 0)) {
    return undefined;
  }
  const parsed: ProgramPlan = JSON.parse(JSON.stringify(candidate));
  const existingNames = new Set((parsed.specs ?? []).map((existing) => existing.name));
  if (sealedSpecs.every((sealed) => existingNames.has(sealed.name))) {
    return undefined;
  }
  const mergedSpecs = mergedOpenSpecs(parsed.specs, sealedSpecs);
  const mergedObjSpecs = mergedOpenSpecs(parsed.objective.specs ?? parsed.specs, sealedSpecs);
  return compileProgram(rebuildSourceWithSpecs(parsed, mergedSpecs), {
    ...parsed.objective,
    ...(mergedObjSpecs !== undefined && { specs: mergedObjSpecs }),
  });
}

function compileEmbedded(source: JsonObject, objective: JsonObject, grant: CheckObjective): ProgramPlan {
  const sealedSpecs = (grant.specs ?? []).filter((entry) => entry.isSealed === true);
  const embeddedObjective: CheckObjective = JSON.parse(JSON.stringify(objective));
  const embeddedSource: Source = JSON.parse(JSON.stringify(source));
  const hydratedSourceSpecs = mergedOpenSpecs(embeddedSource.specs, sealedSpecs);
  const hydratedObjSpecs = mergedOpenSpecs(embeddedObjective.specs ?? embeddedSource.specs, sealedSpecs);
  return compileProgram(
    {
      ...inheritAutoSealedConfinement(embeddedSource, grant),
      ...(hydratedSourceSpecs !== undefined && { specs: hydratedSourceSpecs }),
    },
    {
      ...inheritAutoSealedConfinement(embeddedObjective, grant),
      ...(hydratedObjSpecs !== undefined && { specs: hydratedObjSpecs }),
    },
  );
}

function compileCandidatePlan(
  candidate: JsonObject,
  port: NonNullable<ProgramPlan["objective"]["extension"]>["ports"][number],
): ProgramPlan {
  const sealedSpecs = (port.child.specs ?? []).filter((entry) => entry.isSealed === true);
  if (isJsonObjectValue(candidate.source) && isJsonObjectValue(candidate.objective)) {
    if (port.isOpenTopology === true) {
      return compileEmbedded(candidate.source, candidate.objective, port.child);
    }
    const fixedSource: Source = JSON.parse(JSON.stringify(candidate.source));
    return compileProgram(fixedSource, port.child);
  }
  if (candidate.version !== undefined) {
    if (port.isOpenTopology === true) {
      const rehydrated = rehydrateOpenCompiledPlan(candidate, sealedSpecs);
      if (rehydrated !== undefined) {
        return rehydrated;
      }
    }
    // The immutable bytes are independently rechecked by verifyLink before registration.
    return JSON.parse(JSON.stringify(candidate));
  }
  if (port.isOpenTopology === true) {
    return compileOpenTopologySource(candidate, port);
  }
  const source: Source = JSON.parse(JSON.stringify(candidate));
  return compileProgram(source, port.child);
}

/** Construction here consumes data only. Never import a module or run a proposed handler. */
function compileBatchProposal(
  broker: Broker,
  request: Request,
  options: { readonly parent: ProgramPlan; readonly precompiled?: PrecompiledProposalInput },
): CompiledProposal {
  const { parent, precompiled } = options;
  if (precompiled?.compileError !== undefined) {
    throw precompiled.compileError;
  }
  const port = parent.objective.extension?.ports.find(
    (candidatePort) => candidatePort.id === request.attachment?.port,
  );
  if (!port) {
    throw new Error("Unknown proposal port");
  }
  const body: JsonValue = JSON.parse(request.payload);
  if (!(isJsonObjectValue(body) && isJsonObjectValue(body.arguments))) {
    throw new Error("Missing attachment payload");
  }
  const args = body.arguments;
  let rawProposal: JsonValue | undefined = args.proposal;
  let rawInitial: JsonValue | undefined = args.initial;
  let rawBatch: JsonValue | undefined = args.batch;
  let rawSubject: JsonValue | undefined = args.subject;
  if (typeof args.artifactId === "string") {
    const committed = brokerRecord(broker, request, args.artifactId);
    rawProposal = committed.proposal;
    rawInitial ??= committed.initial;
    rawBatch ??= committed.batch;
    rawSubject ??= committed.subject;
  }
  const unwrapped = unwrapProposalInput(rawProposal ?? args, {
    rawProposalPath: args.proposalPath,
    rawTypescript: args.typescript,
    rawCwd: args.cwd,
    rawInitial,
  });
  const baseCandidate = precompiled?.compiledCandidate ?? unwrapped.candidate;
  if (baseCandidate === undefined) {
    throw new Error("Expected a data-only child program");
  }
  const candidate = applyInitialOverrides(baseCandidate, unwrapped.initial);
  if (rawSubject !== undefined && typeof rawSubject !== "string") {
    throw new Error("Expected string subject for attachment");
  }
  const subject = rawSubject;
  const plan = compileCandidatePlan(candidate, port);
  const effectiveRawBatch = rawBatch ?? unwrapped.batch ?? precompiled?.batchFromTs ?? candidate.batch;
  if (effectiveRawBatch === undefined || effectiveRawBatch === "") {
    return { plan, ...(subject !== undefined && { subject }) };
  }
  return {
    plan,
    batch: verifyBatch(plan, parseJsonCandidate(effectiveRawBatch)),
    ...(subject !== undefined && { subject }),
  };
}

function hashedReservation(reservation: {
  readonly plan: ProgramPlan;
  readonly batch?: Batch;
  readonly subject?: string;
}): unknown {
  if (reservation.batch === undefined && reservation.subject === undefined) {
    return reservation.plan;
  }
  return {
    plan: reservation.plan,
    ...(reservation.batch !== undefined && { batch: reservation.batch }),
    ...(reservation.subject !== undefined && { subject: reservation.subject }),
  };
}

function populateDynamicProposal(
  command: { child?: ProgramPlan; batch?: Batch; subject?: string },
  dynamic: {
    readonly request: Request;
    readonly broker: Broker;
    readonly precompiled?: PrecompiledProposalInput;
  },
  parentPlan: ProgramPlan,
): void {
  const compiled = compileBatchProposal(dynamic.broker, dynamic.request, {
    parent: parentPlan,
    ...(dynamic.precompiled !== undefined && { precompiled: dynamic.precompiled }),
  });
  command.child = compiled.plan;
  if (compiled.batch !== undefined) {
    command.batch = compiled.batch;
  }
  if (compiled.subject !== undefined) {
    command.subject = compiled.subject;
  }
}

export { compileBatchProposal, compileCandidatePlan, hashedReservation, populateDynamicProposal };
