import type { BrokerArtifactProposal } from "../adapters/sqlite/broker-grants.sqlite.ts";

type BrokerRequest = { readonly op: "claim" } | ({ readonly op: "complete" } & BrokerArtifactProposal);
type RawRequest = Partial<Record<"op" | keyof BrokerArtifactProposal, unknown>>;

function parseRequest(line: string): BrokerRequest {
  const parsed: unknown = JSON.parse(line);
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("Malformed broker request");
  }
  const { op, kind, content, mediaType, path }: RawRequest = parsed;
  if (op === "claim") {
    return { op: "claim" };
  }
  if (op === "complete") {
    if ((kind !== "text" && kind !== "json" && kind !== "file") || typeof content !== "string") {
      throw new Error("Malformed broker complete request");
    }
    return {
      op: "complete",
      kind,
      content,
      ...(typeof mediaType === "string" && { mediaType }),
      ...(typeof path === "string" && { path }),
    };
  }
  throw new Error(`Unsupported broker operation: ${String(op)}`);
}

export { parseRequest };
