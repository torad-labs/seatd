import type { StreamCapability } from "@seatd/program/capabilities";
import type { EvidencePort } from "@seatd/program/reactions";
import type { StreamObservation } from "./stream-observer.types.ts";

type Gap = Extract<StreamObservation, { kind: "gap" }>;

function accepts(stream: StreamCapability | undefined, port: EvidencePort, event: string): boolean {
  if (port.event !== undefined) {
    return port.event === event;
  }
  const kinds = stream?.events ?? [];
  if (kinds.length <= 1) {
    return true;
  }
  if (!kinds.includes(port.id)) {
    throw new Error(`Ambiguous stream port ${port.id}: declare its event kind`);
  }
  return port.id === event;
}

/** A gap is a loss of coverage, never an observation on an evidence port.
 * A channel-specific gap does not invalidate a different channel's proof. */
function affectedByGap(
  stream: StreamCapability | undefined,
  ports: readonly EvidencePort[],
  gap: Gap,
): boolean {
  return ports.some((port) => gap.eventKind === undefined || accepts(stream, port, gap.eventKind));
}

function routeStream(
  stream: StreamCapability | undefined,
  ports: readonly EvidencePort[],
  input: { observation: StreamObservation; captured: ReadonlySet<string> },
): EvidencePort | undefined {
  const { observation, captured } = input;
  if (observation.kind === "gap") {
    return;
  }
  return ports.find((port) => !captured.has(port.id) && accepts(stream, port, observation.eventKind));
}

export { affectedByGap, routeStream };
