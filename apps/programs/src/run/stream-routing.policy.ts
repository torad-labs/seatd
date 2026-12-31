import type { StreamCapability } from "@seatd/program/capabilities";
import type { EvidencePort } from "@seatd/program/reactions";
import { type Frontier, nextEvidence } from "./evidence.policy.ts";
import { missingPorts } from "./keyed-coverage.policy.ts";
import type { Admission } from "./reactions.types.ts";
import type { StreamCursorRecord, StreamObservation } from "./stream-observer.types.ts";

type Gap = Extract<StreamObservation, { kind: "gap" }>;
type StreamPort = Frontier["ports"][number];

function referenceOf(obs: StreamObservation): string {
  let position: string;
  if (obs.kind === "gap") {
    position = `gap:${obs.fromCursor}:${obs.toCursor}`;
  } else {
    position = `${obs.cursor}:${obs.eventKind}`;
  }
  return `stream:${obs.capId}:${position}:${JSON.stringify(obs)}`;
}

function cursorOf(obs: StreamObservation): number {
  if (obs.kind === "gap") {
    return obs.toCursor;
  }
  return obs.cursor;
}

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

// Predict only the reductions already enabled by durable mailbox entries.
// Nothing is consumed here; the reducer still records each actual winner.
function pendingAfterDelivery(frontier: Frontier | undefined): ReadonlySet<string> {
  if (!frontier) {
    throw new Error("Missing stream frontier");
  }
  const consumed = [...frontier.consumed];
  const projected = { ...frontier, consumed };
  for (let next = nextEvidence(projected); next !== undefined; next = nextEvidence(projected)) {
    consumed.push(next);
  }
  return new Set(missingPorts(projected).map((port) => port.id));
}

function streamMatcher(
  plan: Admission["plan"],
  ports: readonly StreamPort[],
  options: { readonly capturedPorts: ReadonlySet<string>; required(): ReadonlySet<string> },
): (obs: StreamObservation) => StreamPort | "gap" | undefined {
  const { capturedPorts, required } = options;
  const streams = plan.caps?.filter((cap) => cap.kind === "daemon-stream") ?? [];
  return (obs: StreamObservation): StreamPort | "gap" | undefined => {
    // Bind to the declared producer first. A shared transport name must
    // never let one stream satisfy another stream's evidence obligation.
    const stream = streams.find((cap) => cap.id === obs.capId);
    if (
      streams.length > 0 &&
      (!stream ||
        stream.source !== obs.source ||
        (obs.kind === "event" && !stream.events.includes(obs.eventKind)))
    ) {
      throw new Error("Observation outside the declared stream");
    }
    const unambiguous = !streams.some(
      (cap) => cap.id !== obs.capId && (cap.source === obs.source || cap.id === obs.source),
    );
    const targets = ports.filter(
      ({ producer }) => producer === obs.capId || (unambiguous && producer === obs.source),
    );
    if (obs.kind === "gap") {
      const missing = required();
      const affected = targets.filter((port) => missing.has(port.id) && !capturedPorts.has(port.id));
      if (affectedByGap(stream, affected, obs)) {
        return "gap";
      }
    }
    return routeStream(stream, targets, { observation: obs, captured: capturedPorts });
  };
}

/** A tick's watch is its anchor and moves with every tick, so only its position identifies it. */
function isAlreadyCommitted(
  saved: StreamCursorRecord | undefined,
  obs: Extract<StreamObservation, { kind: "event" }>,
): boolean {
  if (saved === undefined || (obs.source !== "timer" && obs.watch !== saved.watch)) {
    return false;
  }
  return obs.cursor <= saved.cursor;
}

export {
  affectedByGap,
  cursorOf,
  isAlreadyCommitted,
  pendingAfterDelivery,
  referenceOf,
  routeStream,
  streamMatcher,
};
