import type { Batch, ProgramPlan, Ticket } from "@seatd/program/reactions";

type State = "queued" | "active" | "withdrawing" | "settled" | "cancelled" | "quarantined";

interface Item {
  readonly id: string;
  readonly subject: string;
  readonly run: string;
  readonly state: State;
  readonly supersedes?: string;
  readonly ticket?: Ticket;
  readonly disposition?: string;
}

interface Replacement {
  readonly slot: string;
  readonly run: string;
  readonly supersedes: string;
}

interface BatchRecord {
  readonly replacements?: readonly Replacement[];
  readonly id: string;
  readonly plan: ProgramPlan;
  readonly batch: Batch;
  readonly slots: readonly Item[];
}

/** One occupied place: a slot at work, a quarantined one, or one a failed cleanup still holds. */
interface Place {
  batch: string;
  slot: string;
  run: string;
  state: State;
}

/** One waiting slot of a batch with a service: how many waiting slots of that service are due a place before it. */
interface Waiting {
  run: string;
  service: string;
  ahead: number;
}

function isAtWork({ state }: Pick<Item, "state">): boolean {
  return state === "active" || state === "withdrawing";
}

function isPending(slot: Item): boolean {
  return slot.state === "queued" || isAtWork(slot);
}

interface Row {
  id: string;
  subject: string;
  run: string;
  state: State;
  disposition: string | null;
  supersedes: string | null;
}

function slotOf(client: string, { service }: Batch, row: Row): Item {
  const { run, disposition, supersedes, ...details } = row;
  return {
    ...details,
    run,
    ...(supersedes !== null && { supersedes }),
    ...(disposition !== null && { disposition }),
    ...(service && { ticket: { id: run, provider: service.id, revision: service.revision, client } }),
  };
}

function grade(slot: Item): "success" | "loss" | "invalid" | "unresolved" | "skipped" {
  if (slot.state === "cancelled" && slot.disposition === "early-stop") {
    return "skipped";
  }
  if (slot.state !== "settled" || slot.disposition === "uncertain") {
    return "unresolved";
  }
  switch (slot.disposition) {
    case "success":
    case "graduated":
      return "success";
    case "loss":
    case "failure":
    case "exhausted":
      return "loss";
    default:
      return "invalid";
  }
}

interface BatchSummary {
  readonly status: "empty" | "interrupted" | "invalid" | "insufficient" | "stopped" | "complete";
  readonly counts: {
    readonly expected: number;
    readonly success: number;
    readonly loss: number;
    readonly graded: number;
    readonly skipped: number;
    readonly invalid: number;
    readonly unresolved: number;
    readonly physical: number;
    readonly replacements: number;
  };
}

function summary({ batch, slots, replacements }: BatchRecord): BatchSummary {
  const counts: Record<ReturnType<typeof grade>, number> = {
    success: 0,
    loss: 0,
    invalid: 0,
    skipped: 0,
    unresolved: 0,
  };
  for (const slot of slots) {
    counts[grade(slot)] += 1;
  }
  const expected = batch.slots.length;
  const graded = counts.success + counts.loss;
  const replaced = replacements?.length ?? 0;
  let status: BatchSummary["status"] = "complete";
  if (expected === 0) {
    status = "empty";
  } else if (counts.unresolved > 0) {
    status = "interrupted";
  } else if (counts.invalid > 0) {
    status = "invalid";
  } else if (counts.success < (batch.completion?.minimumSuccesses ?? 0)) {
    status = "insufficient";
  } else if (counts.skipped > 0) {
    status = "stopped";
  }
  return {
    status,
    counts: {
      expected,
      ...counts,
      graded,
      physical: expected - counts.skipped + replaced,
      replacements: replaced,
    },
  };
}

export {
  type BatchRecord,
  grade,
  type Item,
  isAtWork,
  isPending,
  type Place,
  type Replacement,
  type Row,
  type State,
  slotOf,
  summary,
  type Waiting,
};
