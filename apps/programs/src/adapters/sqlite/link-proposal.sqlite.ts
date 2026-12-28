import {
  type Batch,
  compileOpenTopologySource,
  compileProgram,
  type ProgramPlan,
  type Source,
  verifyBatch,
} from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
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
): { readonly proposal: JsonValue; readonly batch?: JsonValue; readonly subject?: JsonValue } {
  const producer = request.attachment?.producer;
  if (producer === undefined || producer.length === 0) {
    throw new Error("No proposal-producing operation");
  }
  const operation = digest([request.run, producer]);
  const artifact = broker.boundArtifact(request.run, operation);
  if (
    artifact?.kind !== "json" ||
    artifact.id !== artifactId ||
    artifact.digest !== Bun.SHA256.hash(artifact.content, "hex")
  ) {
    throw new Error("No matching committed proposal for this operation");
  }
  const record: JsonValue = JSON.parse(artifact.content);
  if (!isJsonObjectValue(record) || record.operation !== operation || !isJsonObjectValue(record.proposal)) {
    throw new Error("Wrong proposal operation");
  }
  return {
    proposal: record.proposal,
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

function compileCandidatePlan(
  candidate: Record<string, JsonValue>,
  port: NonNullable<ProgramPlan["objective"]["extension"]>["ports"][number],
): ProgramPlan {
  if (candidate.version !== undefined) {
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
function compileBatchProposal(broker: Broker, request: Request, parent: ProgramPlan): CompiledProposal {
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
  let candidate: JsonValue = args.proposal ?? args;
  let rawBatch: JsonValue | undefined = args.batch;
  let rawSubject: JsonValue | undefined = args.subject;
  if (typeof args.artifactId === "string") {
    const committed = brokerRecord(broker, request, args.artifactId);
    candidate = committed.proposal;
    rawBatch ??= committed.batch;
    rawSubject ??= committed.subject;
  } else {
    candidate = parseJsonCandidate(candidate);
  }
  if (!isJsonObjectValue(candidate)) {
    throw new Error("Expected a data-only child program");
  }
  if (rawSubject !== undefined && typeof rawSubject !== "string") {
    throw new Error("Expected string subject for attachment");
  }
  const subject = rawSubject;
  const plan = compileCandidatePlan(candidate, port);
  if (rawBatch === undefined) {
    return { plan, ...(subject !== undefined && { subject }) };
  }
  const verified = verifyBatch(plan, parseJsonCandidate(rawBatch));
  return {
    plan,
    batch: {
      ...verified,
      completion: verified.completion ?? {},
    },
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
  dynamic: { readonly request: Request; readonly broker: Broker },
  parentPlan: ProgramPlan,
): void {
  const compiled = compileBatchProposal(dynamic.broker, dynamic.request, parentPlan);
  command.child = compiled.plan;
  if (compiled.batch !== undefined) {
    command.batch = compiled.batch;
  }
  if (compiled.subject !== undefined) {
    command.subject = compiled.subject;
  }
}

export { compileBatchProposal, hashedReservation, populateDynamicProposal };
