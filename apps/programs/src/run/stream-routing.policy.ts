import type { StreamCapability } from "@seatd/program/capabilities";
import type { EvidencePort } from "@seatd/program/reactions";
import type { StreamObservation } from "./stream-observer.types.ts";

/** A one-kind stream may fill repeated slots. Mixed streams bind by an
 * explicit kind or the matching port ID, never by arrival/list order. */
function routeStream(
  stream: StreamCapability | undefined,
  ports: readonly EvidencePort[],
  input: { observation: StreamObservation; captured: ReadonlySet<string> },
): EvidencePort | undefined {
  const { observation, captured } = input;
  const candidates = ports.filter((port) => !captured.has(port.id));
  if (observation.eventKind === undefined) {
    return candidates[0];
  }
  const kinds = stream?.events ?? [];
  return candidates.find((port) => {
    if (port.event !== undefined) {
      return port.event === observation.eventKind;
    }
    if (kinds.length <= 1) {
      return true;
    }
    if (!kinds.includes(port.id)) {
      throw new Error(`Ambiguous stream port ${port.id}: declare its event kind`);
    }
    return port.id === observation.eventKind;
  });
}

export { routeStream };
