import type { Observation } from "../../run/evidence.policy.ts";
import type { Admission, Input } from "../../run/reactions.types.ts";
import {
  isMidRunDeliverable,
  isPreStartFrontier,
  isQuiescentForStreamDelivery,
  resolveMidRunStreamInput,
  streamOf,
} from "../../run/stream-delivery.policy.ts";
import type {
  ChannelRead,
  StreamCursorRecord,
  StreamObservation,
} from "../../run/stream-observer.adapter.ts";
import {
  cursorOf,
  isAlreadyCommitted,
  pendingAfterDelivery,
  referenceOf,
  streamMatcher,
} from "../../run/stream-routing.policy.ts";
import type { ReactionStore } from "./reactions.sqlite.ts";
import { staleKey } from "./reactions-side.sqlite.ts";
import { readCursor, writeCursor } from "./stream-cursor.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Db = WorkflowStore["db"];
type StreamEvent = Extract<StreamObservation, { kind: "event" }>;

const STREAM_QUEUE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS endpoint_stream_queue(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run TEXT NOT NULL,
    cap_id TEXT NOT NULL,
    event_kind TEXT NOT NULL,
    observation TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS endpoint_stream_queue_heads ON endpoint_stream_queue(run, cap_id, event_kind, seq);
`;

const initializedQueueDbs = new WeakSet<Db>();

function ensureStreamQueueTable(db: Db): void {
  if (!initializedQueueDbs.has(db)) {
    db.run(STREAM_QUEUE_SCHEMA);
    initializedQueueDbs.add(db);
  }
}

function hasQueuedStreamObservations(db: Db, run: string): boolean {
  return db.query("SELECT 1 FROM endpoint_stream_queue WHERE run=? LIMIT 1").get(run) !== null;
}

/** A settled run takes no more events. */
function discardStreamQueue(db: Db, run: string): void {
  ensureStreamQueueTable(db);
  db.run("DELETE FROM endpoint_stream_queue WHERE run=?", [run]);
}

/**
 * Keep an event until the run can take it. A gap is no event: the started run goes on past it.
 * Only the latest undelivered tick of a timer says anything new.
 */
function enqueueEvent(
  db: Db,
  run: string,
  { plan, obs }: { plan: Admission["plan"]; obs: StreamObservation },
): void {
  if (obs.kind === "gap") {
    return;
  }
  const { capId, eventKind } = obs;
  if (!isMidRunDeliverable(plan, obs) || isAlreadyCommitted(readCursor(db, { run, capId }), obs)) {
    return;
  }
  if (obs.source === "timer") {
    db.run("DELETE FROM endpoint_stream_queue WHERE run=? AND cap_id=?", [run, capId]);
  }
  db.run("INSERT INTO endpoint_stream_queue(run, cap_id, event_kind, observation) VALUES(?,?,?,?)", [
    run,
    capId,
    eventKind,
    JSON.stringify(obs),
  ]);
}

function append(journal: ReactionStore, run: string, fact: Observation, at: number): boolean {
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

/** The daemon cursor counts raw entries. The journal orders selected facts (including
 * explicit gaps) consecutively within each producer generation. */
function captureFrontierObservations(
  db: Db,
  run: string,
  options: {
    readonly observations: readonly StreamObservation[];
    readonly journal: ReactionStore;
    readonly subject: string;
    readonly at: number;
  },
): { readonly stored: number; readonly acknowledged: number; readonly lastStoredCursor?: number } {
  const { observations, journal, subject, at } = options;
  const { cut } = journal.read(run);
  if (cut.frontier === undefined) {
    return { stored: 0, acknowledged: 0 };
  }
  const { ports, mailbox } = cut.frontier;
  const { version, plan } = journal.admission(run);
  const capturedPorts = new Set(mailbox.map(({ fact }) => fact.id));
  const required = (): ReadonlySet<string> => pendingAfterDelivery(journal.read(run).cut.frontier);
  const matchPort = streamMatcher(plan, ports, { capturedPorts, required });
  const references = new Set(mailbox.map(({ fact }) => fact.reference));
  const received = new Map(
    mailbox.map(({ fact }): [string, number] => [`${fact.producer}:${fact.generation}`, fact.sequence ?? 0]),
  );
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
    } else if (!matched) {
      // No port needs it, but the started program may: this cursor will not come back to it.
      enqueueEvent(db, run, { plan, obs });
    }
    acknowledged += 1;
    lastStoredCursor = cursorOf(obs);
  }
  return { stored, acknowledged, ...(lastStoredCursor !== undefined && { lastStoredCursor }) };
}

interface DrainOptions {
  readonly plan: Admission["plan"];
  readonly journal: ReactionStore;
  readonly at: number;
}

/** The oldest event the run waits for now. One that nothing is armed for holds back only its own kind. */
function nextDelivery(
  db: Db,
  run: string,
  { plan, journal, at }: DrainOptions,
): { readonly seq: number; readonly revision: number; readonly input: Input | "refused" } | undefined {
  const { revision, cut } = journal.read(run);
  if (!isQuiescentForStreamDelivery(cut, at)) {
    return undefined;
  }
  const heads = db
    .query<{ seq: number; observation: string }, [string]>(
      "SELECT MIN(seq) AS seq, observation FROM endpoint_stream_queue WHERE run=? GROUP BY cap_id, event_kind ORDER BY 1",
    )
    .all(run);
  for (const { seq, observation } of heads) {
    const obs: StreamEvent = JSON.parse(observation);
    const input = resolveMidRunStreamInput(plan, cut, {
      obs,
      at,
      isStale: (event: Input) => staleKey(db, run, cut, event),
    });
    if (input !== undefined) {
      return { seq, revision, input };
    }
  }
  return undefined;
}

function drainStreamQueue(db: Db, run: string, options: DrainOptions): number {
  const { journal, at } = options;
  const delivered: number[] = [];
  for (let next = nextDelivery(db, run, options); next !== undefined; next = nextDelivery(db, run, options)) {
    db.run("DELETE FROM endpoint_stream_queue WHERE seq=?", [next.seq]);
    if (next.input !== "refused") {
      journal.commit(run, next.revision, { input: next.input, at });
      delivered.push(next.seq);
    }
  }
  return delivered.length;
}

interface StreamBatch {
  readonly observations: readonly StreamObservation[];
  readonly cursorUpdate?: StreamCursorRecord;
  readonly journal: ReactionStore;
  readonly subject: string;
  readonly at: number;
  /** The run is busy: keep what arrived, and deliver it once the run waits again. */
  readonly isEnqueueOnly?: boolean;
}

function pendingChannelReads(db: Db, { run, capId }: { run: string; capId: string }): readonly ChannelRead[] {
  return db
    .query<ChannelRead, [string, string]>(
      "SELECT id, channel, cursor FROM endpoint_channel_reads WHERE run=? AND cap_id=? ORDER BY cursor",
    )
    .all(run, capId);
}

function commitFrontierBatch(db: Db, run: string, options: StreamBatch): number {
  const { observations, cursorUpdate, journal, subject, at } = options;
  const captured = captureFrontierObservations(db, run, { observations, journal, subject, at });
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
  return captured.stored;
}

function commitMidRunBatch(db: Db, run: string, options: StreamBatch): number {
  const { observations, cursorUpdate, journal, at, isEnqueueOnly } = options;
  const { plan } = journal.admission(run);
  for (const obs of observations) {
    streamOf(plan, obs);
    enqueueEvent(db, run, { plan, obs });
  }
  if (cursorUpdate !== undefined) {
    writeCursor(db, cursorUpdate);
  }
  if (isEnqueueOnly === true) {
    return 0;
  }
  return drainStreamQueue(db, run, { plan, journal, at });
}

function commitStreamBatch(db: Db, run: string, options: StreamBatch): number {
  ensureStreamQueueTable(db);
  const { observations, cursorUpdate, journal } = options;
  if (observations.length === 0 && cursorUpdate === undefined && !hasQueuedStreamObservations(db, run)) {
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
    const { cut } = journal.read(run);
    if (isPreStartFrontier(cut)) {
      stored = commitFrontierBatch(db, run, options);
    } else if (cut.phase !== "closed") {
      stored = commitMidRunBatch(db, run, options);
    }
  }).immediate();
  return stored;
}

export type { StreamBatch };
export { commitStreamBatch, discardStreamQueue, pendingChannelReads };
