import { type Frontier, nextEvidence, type Observation } from "../../run/evidence.policy.ts";
import { missingPorts } from "../../run/keyed-coverage.policy.ts";
import type { Admission } from "../../run/reactions.types.ts";
import type {
  ChannelRead,
  StreamCursorRecord,
  StreamObservation,
} from "../../run/stream-observer.adapter.ts";
import { affectedByGap, routeStream } from "../../run/stream-routing.policy.ts";
import type { reactions } from "./reactions.sqlite.ts";
import { writeCursor } from "./stream-cursor.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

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

function append(journal: ReturnType<typeof reactions>, run: string, fact: Observation, at: number): boolean {
  try {
    journal.capture(run, { input: { kind: "observe", fact }, at });
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Evidence backpressure:")) {
      return false;
    }
    throw error;
  }
}

type StreamPort = Frontier["ports"][number];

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
  capturedPorts: ReadonlySet<string>,
  required: () => ReadonlySet<string>,
): (obs: StreamObservation) => StreamPort | "gap" | undefined {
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
): { readonly stored: number; readonly acknowledged: number; readonly lastStoredCursor?: number } {
  const { observations, journal, subject, at } = options;
  const { cut } = journal.read(run);
  if (cut.phase !== "waiting" || cut.frontier === undefined) {
    return { stored: 0, acknowledged: 0 };
  }
  const { ports, mailbox } = cut.frontier;
  const { version, plan } = journal.admission(run);

  const capturedPorts = new Set(mailbox.map(({ fact }) => fact.id));
  const required = (): ReadonlySet<string> => pendingAfterDelivery(journal.read(run).cut.frontier);
  const matchPort = streamMatcher(plan, ports, capturedPorts, required);
  const references = new Set(mailbox.map(({ fact }) => fact.reference));
  const received = new Map<string, number>();
  for (const { fact } of mailbox) {
    received.set(`${fact.producer}:${fact.generation}`, fact.sequence ?? 0);
  }
  let stored = 0;
  let acknowledged = 0;
  let lastStoredCursor: number | undefined;
  for (const obs of observations) {
    const reference = referenceOf(obs);
    const matched = matchPort(obs);
    if (matched === "gap") {
      // Keep the diagnostic and the failed cut in the same transaction as the
      // raw cursor. A later event cannot repair the missing part of this cut.
      const input = { kind: "invalidate", reason: "withdrawn", version, gap: reference } as const;
      journal.capture(run, { input, at });
      return { stored: stored + 1, acknowledged: acknowledged + 1, lastStoredCursor: cursorOf(obs) };
    }
    if (matched && !references.has(reference)) {
      const { id, producer, generation } = matched;
      const key = `${producer}:${generation}`;
      const sequence = (received.get(key) ?? 0) + 1;
      const fact = {
        id,
        producer,
        generation,
        subject,
        version,
        reference,
        isPositive: obs.kind === "event",
        sequence,
      };
      if (!append(journal, run, fact, at)) {
        // Commit the accepted prefix; the next poll resumes at the first unaccepted entry.
        break;
      }
      capturedPorts.add(id);
      references.add(reference);
      received.set(key, sequence);
      stored += 1;
    }
    acknowledged += 1;
    lastStoredCursor = cursorOf(obs);
  }
  return { stored, acknowledged, ...(lastStoredCursor !== undefined && { lastStoredCursor }) };
}

interface StreamBatch {
  readonly observations: readonly StreamObservation[];
  readonly cursorUpdate?: StreamCursorRecord;
  readonly journal: ReturnType<typeof reactions>;
  readonly subject: string;
  readonly at: number;
}

function pendingChannelReads(
  db: WorkflowStore["db"],
  { run, capId }: { run: string; capId: string },
): readonly ChannelRead[] {
  return db
    .query<ChannelRead, [string, string]>(
      "SELECT id, channel, cursor FROM endpoint_channel_reads WHERE run=? AND cap_id=? ORDER BY cursor",
    )
    .all(run, capId);
}

function commitStreamBatch(db: WorkflowStore["db"], run: string, options: StreamBatch): number {
  const { observations, cursorUpdate, journal, subject, at } = options;
  if (observations.length === 0 && cursorUpdate === undefined) {
    return 0;
  }
  let stored = 0;
  db.transaction(() => {
    const firstRead = cursorUpdate?.channelReadIds?.[0];
    if (
      cursorUpdate &&
      firstRead &&
      pendingChannelReads(db, { run, capId: cursorUpdate.capId })[0]?.id !== firstRead
    ) {
      // A late batch cannot supersede a gap already committed by recovery.
      return;
    }
    const captured = captureStreamObservations(run, { observations, journal, subject, at });
    ({ stored } = captured);
    if (cursorUpdate !== undefined && (observations.length === 0 || captured.acknowledged > 0)) {
      let nextCursor = cursorUpdate.cursor;
      if (captured.acknowledged < observations.length && captured.lastStoredCursor !== undefined) {
        nextCursor = captured.lastStoredCursor;
      }
      writeCursor(db, {
        ...cursorUpdate,
        cursor: nextCursor,
        ...(cursorUpdate.channelReadIds && {
          channelReadIds: cursorUpdate.channelReadIds.slice(0, captured.acknowledged),
        }),
      });
    }
  }).immediate();
  return stored;
}

export type { StreamBatch };
export { commitStreamBatch, pendingChannelReads };
