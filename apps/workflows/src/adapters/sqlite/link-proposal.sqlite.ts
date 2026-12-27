import { compileProgram, type ReactionPlan, type Source } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Request } from "../../run/reactions.policy.ts";
import { digest } from "../../run/values.policy.ts";
import type { Broker } from "./broker.sqlite.ts";

function brokerSource(broker: Broker, request: Request, artifactId: string): JsonValue {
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
  return record.proposal;
}

/** Construction here consumes data only. Never import a module or run a proposed handler. */
function compileProposal(broker: Broker, request: Request, parent: ReactionPlan): ReactionPlan {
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
  if (typeof args.artifactId === "string") {
    candidate = brokerSource(broker, request, args.artifactId);
  } else if (typeof candidate === "string") {
    candidate = JSON.parse(candidate);
  }
  if (!isJsonObjectValue(candidate)) {
    throw new Error("Expected a data-only child program");
  }
  if (candidate.version !== undefined) {
    // The immutable bytes are independently rechecked by verifyLink before registration.
    return JSON.parse(JSON.stringify(candidate));
  }
  const source: Source = JSON.parse(JSON.stringify(candidate));
  return compileProgram(source, port.child);
}

export { compileProposal };
