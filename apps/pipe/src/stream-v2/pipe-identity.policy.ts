import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalHealthKind,
  PipeJournalState,
} from "./pipe-journal.types.ts";

function isJournalHealthKind(value: string): value is PipeJournalHealthKind {
  return (
    value === "active" ||
    value === "degraded" ||
    value === "unhealthy" ||
    value === "sealing" ||
    value === "sealed" ||
    value === "closedUnsealed"
  );
}

/** Builds the initial durable identity mapping for a pipe source. */
function createIdentityMapping(input: {
  readonly source: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly catalogRev?: number;
  readonly at: number;
}): PipeIdentityMapping {
  return {
    v: 2,
    source: input.source,
    child: 0,
    driverGeneration: 0,
    seat: input.seat,
    episode: input.episode,
    catalogRev: input.catalogRev ?? 1,
    health: "active",
    isSealed: false,
    lastSeq: 0,
    updatedAt: input.at,
  };
}

/** Pure update of the durable identity mapping. Never lets `child` or `catalogRev` move backward. */
function applyIdentityPatch(
  current: PipeIdentityMapping,
  patch: PipeIdentityPatch,
  options: { readonly state: PipeJournalState; readonly lastSeq: number; readonly at: number },
): PipeIdentityMapping {
  let nextChild = current.child;
  if (patch.child !== undefined) {
    nextChild = Math.max(current.child, patch.child);
  }
  let nextCatalogRev = current.catalogRev;
  if (patch.catalogRev !== undefined) {
    nextCatalogRev = Math.max(current.catalogRev, patch.catalogRev);
  }
  return {
    ...current,
    ...(patch.parentSource !== undefined && { parentSource: patch.parentSource }),
    child: nextChild,
    driverGeneration: patch.driverGeneration ?? current.driverGeneration,
    seat: patch.seat ?? current.seat,
    episode: patch.episode ?? current.episode,
    catalogRev: nextCatalogRev,
    health: options.state.kind,
    isSealed: options.state.kind === "sealed",
    lastSeq: Math.max(current.lastSeq, options.lastSeq),
    updatedAt: options.at,
  };
}

/** Monotonic consumer watermark update. Acknowledging a cursor never moves backward or deletes data. */
function advanceConsumerWatermark(
  current: PipeConsumerWatermark | undefined,
  input: {
    readonly consumer: string;
    readonly ackSeq: number;
    readonly committedSeq: number;
    readonly at: number;
  },
): PipeConsumerWatermark {
  const clamped = Math.max(0, Math.min(input.ackSeq, input.committedSeq));
  let nextSeq = clamped;
  if (current !== undefined) {
    nextSeq = Math.max(current.ackSeq, clamped);
  }
  return {
    consumer: input.consumer,
    ackSeq: nextSeq,
    updatedAt: input.at,
  };
}

export { advanceConsumerWatermark, applyIdentityPatch, createIdentityMapping, isJournalHealthKind };
