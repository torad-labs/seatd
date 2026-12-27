import type { StreamObservation } from "../../run/stream-observer.adapter.ts";
import type { reactions } from "./reactions.sqlite.ts";

function referenceOf(obs: StreamObservation): string {
  const position =
    obs.kind === "gap" ? `gap:${obs.fromCursor}:${obs.toCursor}` : `${obs.cursor}:${obs.eventKind}`;
  return `stream:${obs.capId}:${position}:${JSON.stringify(obs)}`;
}

/** The daemon cursor counts raw entries. The journal orders selected facts (including
 * explicit gaps) consecutively within each producer generation. */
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
  const { ports, mailbox } = cut.frontier;
  const capturedPorts = new Set(mailbox.map(({ fact }) => fact.id));
  const references = new Set(mailbox.map(({ fact }) => fact.reference));
  const received = new Map<string, number>();
  for (const { fact } of mailbox) {
    received.set(`${fact.producer}:${fact.generation}`, fact.sequence ?? 0);
  }
  let stored = 0;
  let lastStoredCursor: number | undefined;
  for (const obs of observations) {
    const reference = referenceOf(obs);
    const matched = ports.find(
      (port) => !capturedPorts.has(port.id) && (port.producer === obs.capId || port.producer === obs.source),
    );
    if (matched && !references.has(reference)) {
      const { id, producer, generation } = matched;
      const key = `${producer}:${generation}`;
      const sequence = (received.get(key) ?? 0) + 1;
      const fact = {
        id,
        producer,
        generation,
        subject,
        version: 1,
        reference,
        isPositive: obs.kind === "event",
        sequence,
      };
      try {
        journal.capture(run, { input: { kind: "observe", fact }, at });
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith("Evidence backpressure:"))) {
          throw error;
        }
        // Commit the accepted prefix; the next poll resumes at the first unaccepted entry.
        break;
      }
      capturedPorts.add(id);
      references.add(reference);
      received.set(key, sequence);
      lastStoredCursor = obs.kind === "gap" ? obs.toCursor : obs.cursor;
      stored += 1;
    }
  }
  return { stored, ...(lastStoredCursor !== undefined && { lastStoredCursor }) };
}

export { captureStreamObservations };
