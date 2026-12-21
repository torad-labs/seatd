import type {
  PipeFactFrameBody,
  PipeProcessFrameBody,
  PipeStreamV2Frame,
} from "@seatd/protocol/pipe-stream-v2.types";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeJournalHealthKind,
  PipeOpenEntity,
  PipeOpenProcess,
  PipeStreamSnapshot,
} from "./pipe-journal.types.ts";

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "ended",
  "completed",
  "succeeded",
  "failed",
  "interrupted",
  "incomplete",
  "requeued",
  "lost",
  "replaced",
  "settled",
  "answered",
  "stopped",
  "allowed",
  "denied",
  "withdrawn",
  "closed",
  "cancelled",
]);

interface SnapshotAccumulator {
  readonly turns: Map<string, PipeOpenEntity>;
  readonly prompts: Map<string, PipeOpenEntity>;
  readonly tasks: Map<string, PipeOpenEntity>;
  readonly taskStarts: Map<string, string>;
  readonly processes: Map<string, PipeOpenProcess>;
  catalogRev: number;
  child: number;
  hasGap: boolean;
  isSealed: boolean;
  health: PipeJournalHealthKind;
}

function applyProcessFrame(
  processes: Map<string, PipeOpenProcess>,
  frame: PipeProcessFrameBody & { readonly child: number; readonly seq: number },
): void {
  const key = `${frame.child}:${frame.pid}`;
  if (frame.event === "exited") {
    processes.delete(key);
    return;
  }
  const existing = processes.get(key);
  processes.set(key, {
    pid: frame.pid,
    parentPid: frame.parentPid,
    child: frame.child,
    command: frame.command,
    cwd: frame.cwd ?? existing?.cwd,
    coverage: frame.coverage,
    startedSeq: existing?.startedSeq ?? frame.seq,
    use: frame.use ?? existing?.use,
  });
}

function entityBucketOf(
  acc: SnapshotAccumulator,
  kind: PipeFactFrameBody["entityKind"],
): Map<string, PipeOpenEntity> | undefined {
  if (kind === "turn") {
    return acc.turns;
  }
  if (kind === "prompt") {
    return acc.prompts;
  }
  if (kind === "task") {
    return acc.tasks;
  }
  return undefined;
}

function snapshotKey(acc: SnapshotAccumulator, frame: PipeFactFrameBody): string | undefined {
  const { entity, entityKind, fact, factId } = frame;
  if (entityKind !== "task" || (fact !== "taskStarted" && fact !== "taskEnded")) {
    return `${frame.generation}:${entity}`;
  }
  // Task identities span replacements. An end must cite that task's own start.
  const key = `task:${entity}`;
  if (fact === "taskStarted") {
    if (factId !== undefined) {
      acc.taskStarts.set(key, factId);
    }
    return key;
  }
  const start = acc.taskStarts.get(key);
  if (start === undefined || !frame.parents?.includes(start)) {
    return undefined;
  }
  acc.taskStarts.delete(key);
  return key;
}

function applyFactFrame(
  acc: SnapshotAccumulator,
  frame: PipeFactFrameBody & { readonly child: number; readonly seq: number },
): void {
  const bucket = entityBucketOf(acc, frame.entityKind);
  if (bucket === undefined || frame.entity === undefined) {
    return;
  }
  const key = snapshotKey(acc, frame);
  if (key === undefined) {
    return;
  }
  const status = frame.status ?? "open";
  if (TERMINAL_STATUSES.has(status)) {
    bucket.delete(key);
    return;
  }
  const existing = bucket.get(key);
  bucket.set(key, {
    id: frame.entity,
    child: frame.child,
    generation: frame.generation,
    catalogRev: frame.catalogRev,
    status,
    openedSeq: existing?.openedSeq ?? frame.seq,
    updatedSeq: frame.seq,
    evidence: frame.evidence,
    parents: frame.parents ?? existing?.parents ?? [],
    payload: frame.payload,
  });
}

function applyFrameToSnapshot(acc: SnapshotAccumulator, frame: PipeStreamV2Frame): void {
  if (frame.child > acc.child) {
    acc.child = frame.child;
  }
  switch (frame.kind) {
    case "catalog":
      acc.catalogRev = frame.catalogRev;
      return;
    case "process":
      applyProcessFrame(acc.processes, frame);
      return;
    case "fact":
      applyFactFrame(acc, frame);
      return;
    case "gap":
      acc.hasGap = true;
      return;
    case "closed":
      acc.isSealed = frame.isSealed;
      if (frame.isSealed) {
        acc.health = "sealed";
      } else {
        acc.health = "closedUnsealed";
      }
      return;
    case "output":
    case "action":
    case "outcome":
      return;
    default: {
      const unreachable: never = frame;
      throw new Error(`unreachable frame kind ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Projects the exact set of open entities, processes, identity, and health at committed sequence `atSeq`. */
function projectPipeSnapshot(input: {
  readonly frames: readonly PipeStreamV2Frame[];
  readonly atSeq: number;
  readonly identity: PipeIdentityMapping;
  readonly health: PipeJournalHealthKind;
  readonly watermarks: Readonly<Record<string, PipeConsumerWatermark>>;
}): PipeStreamSnapshot {
  const isAtTip = input.atSeq >= input.frames.length;
  const acc: SnapshotAccumulator = {
    turns: new Map(),
    prompts: new Map(),
    tasks: new Map(),
    taskStarts: new Map(),
    processes: new Map(),
    catalogRev: 0,
    child: 0,
    hasGap: false,
    isSealed: false,
    health: "active",
  };
  let lastSeq = 0;
  for (const frame of input.frames) {
    if (frame.seq > input.atSeq) {
      break;
    }
    applyFrameToSnapshot(acc, frame);
    lastSeq = frame.seq;
  }
  if (isAtTip) {
    if (acc.catalogRev === 0) {
      acc.catalogRev = input.identity.catalogRev;
    }
    if (acc.health === "active") {
      acc.health = input.health;
    }
  } else if (acc.catalogRev === 0) {
    acc.catalogRev = 1;
  }
  let childValue = acc.child;
  if (input.atSeq === input.identity.lastSeq) {
    childValue = Math.max(acc.child, input.identity.child);
  }
  const snapshotIdentity: PipeIdentityMapping = {
    ...input.identity,
    child: childValue,
    catalogRev: acc.catalogRev,
    health: acc.health,
    isSealed: acc.isSealed,
    lastSeq,
  };
  return {
    atSeq: lastSeq,
    identity: snapshotIdentity,
    health: acc.health,
    isSealed: acc.isSealed,
    hasGap: acc.hasGap,
    turns: [...acc.turns.values()],
    prompts: [...acc.prompts.values()],
    tasks: [...acc.tasks.values()],
    processes: [...acc.processes.values()],
    watermarks: { ...input.watermarks },
  };
}

export { projectPipeSnapshot };
