import type { StreamObservation } from "../../run/stream-observer.adapter.ts";
import type { reactions } from "./reactions.sqlite.ts";

/** Capture daemon-stream observations into the run journal's waiting frontier.
 * Returns the count of stored observations and the last stored event cursor. */
function captureStreamObservations(
  run: string,
  options: {
    readonly observations: readonly StreamObservation[];
    readonly journal: ReturnType<typeof reactions>;
    readonly subject: string;
    readonly at: number;
  },
): { readonly stored: number; readonly lastStoredCursor?: number } {
  const { observations, journal, subject, at } = options;
  const { cut } = journal.read(run);
  if (cut.phase !== "waiting" || cut.frontier === undefined) {
    return { stored: 0 };
  }
  const { ports } = cut.frontier;
  const capturedPorts = new Set<string>();
  let stored = 0;
  let lastStoredCursor: number | undefined;
  for (const obs of observations) {
    const matched = ports.find(
      (port) => !capturedPorts.has(port.id) && (port.producer === obs.capId || port.producer === obs.source),
    );
    if (matched !== undefined) {
      let id = `stream:${obs.capId}:${obs.kind}`;
      let sequence: number | undefined;
      if (obs.kind === "gap") {
        id = `stream:${obs.capId}:gap:${obs.fromCursor}:${obs.toCursor}`;
        lastStoredCursor = obs.toCursor;
      } else {
        id = `stream:${obs.capId}:${obs.cursor}:${obs.eventKind}`;
        sequence = obs.cursor;
        lastStoredCursor = obs.cursor;
      }
      journal.capture(run, {
        input: {
          kind: "observe",
          fact: {
            id: matched.id,
            producer: matched.producer,
            generation: matched.generation,
            subject,
            version: 1,
            reference: `${id}:${JSON.stringify(obs)}`,
            isPositive: obs.kind === "event",
            ...(sequence !== undefined && { sequence }),
          },
        },
        at,
      });
      capturedPorts.add(matched.id);
      stored += 1;
    }
  }
  return { stored, ...(lastStoredCursor !== undefined && { lastStoredCursor }) };
}

export { captureStreamObservations };
