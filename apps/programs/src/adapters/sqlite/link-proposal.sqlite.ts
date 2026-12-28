import {
  type Batch,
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
}

function brokerRecord(
  broker: Broker,
  request: Request,
  artifactId: string,
): { readonly proposal: JsonValue; readonly batch?: JsonValue } {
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
  };
}

function parseJsonCandidate(raw: JsonValue): JsonValue {
  if (typeof raw === "string") {
    return JSON.parse(raw);
  }
  return raw;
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
  if (typeof args.artifactId === "string") {
    const committed = brokerRecord(broker, request, args.artifactId);
    candidate = committed.proposal;
    if (rawBatch === undefined && committed.batch !== undefined) {
      rawBatch = committed.batch;
    }
  } else {
    candidate = parseJsonCandidate(candidate);
  }
  if (!isJsonObjectValue(candidate)) {
    throw new Error("Expected a data-only child program");
  }
  let plan: ProgramPlan;
  if (candidate.version === undefined) {
    const source: Source = JSON.parse(JSON.stringify(candidate));
    plan = compileProgram(source, port.child);
  } else {
    // The immutable bytes are independently rechecked by verifyLink before registration.
    plan = JSON.parse(JSON.stringify(candidate));
  }
  if (rawBatch === undefined) {
    return { plan };
  }
  const parsedBatch = parseJsonCandidate(rawBatch);
  const verified = verifyBatch(plan, parsedBatch);
  return {
    plan,
    batch: {
      ...verified,
      completion: verified.completion ?? {},
    },
  };
}

function compileProposal(broker: Broker, request: Request, parent: ProgramPlan): ProgramPlan {
  return compileBatchProposal(broker, request, parent).plan;
}

function hashedReservation(reservation: { readonly plan: ProgramPlan; readonly batch?: Batch }): unknown {
  if (reservation.batch === undefined) {
    return reservation.plan;
  }
  return { plan: reservation.plan, batch: reservation.batch };
}

function populateDynamicProposal(
  command: { child?: ProgramPlan; batch?: Batch },
  dynamic: { readonly request: Request; readonly broker: Broker },
  parentPlan: ProgramPlan,
): void {
  const compiled = compileBatchProposal(dynamic.broker, dynamic.request, parentPlan);
  command.child = compiled.plan;
  if (compiled.batch !== undefined) {
    command.batch = compiled.batch;
  }
}

export {
  type CompiledProposal,
  compileBatchProposal,
  compileProposal,
  hashedReservation,
  populateDynamicProposal,
};
