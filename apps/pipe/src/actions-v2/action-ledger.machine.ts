import type { ActionKey, ActionReason, ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { configKey, strongerFailure } from "./config-tickets.machine.ts";
import { barriers, type DrainState } from "./drain-barriers.machine.ts";
import type { Grant, PipeIdentity } from "./pipe-capability.policy.ts";

interface Entry {
  readonly action: PipeAction;
  readonly fingerprint: string;
  /** Its answer may be a secret, so it is written down without it (`action-record.service.ts`). */
  readonly isWithheld?: boolean;
  readonly receipt: ActionReceipt;
  readonly admission: number;
  readonly grant?: Grant;
}
interface Ledger extends PipeIdentity {
  readonly owner: string;
  readonly launchIdentity?: string;
  readonly seq: number;
  readonly rows: readonly Entry[];
  readonly cancelled: readonly string[];
  readonly isRetired: boolean;
}
interface Admission extends Pick<Entry, "action" | "fingerprint" | "isWithheld" | "grant"> {
  readonly refusal?: ActionReason | undefined;
  readonly activity?: DrainState;
  /** Why nothing is taken any more, for a ledger that is retired. */
  readonly retirement?: string | undefined;
}
interface Evidence extends ActionKey {
  readonly generation: number;
  readonly outcome: "applied" | "entered" | "refused";
  readonly detail?: string;
  readonly failure?: NonNullable<ActionReceipt["failure"]>;
}
function initialLedger(pipe: PipeIdentity, owner: string): Ledger {
  return { ...pipe, owner, seq: 0, rows: [], cancelled: [], isRetired: false };
}
/** A recovered receipt is usable only by the same launch, never by an older or conflicting child. */
function recoveredLedger(
  prior: Ledger | undefined,
  pipe: PipeIdentity,
  owner: string,
  launchIdentity: string,
): Ledger {
  const ledger = prior ?? { ...initialLedger(pipe, owner), launchIdentity };
  if (
    ledger.owner !== owner ||
    ledger.source !== pipe.source ||
    ledger.launchIdentity !== launchIdentity ||
    ledger.generation > pipe.generation ||
    (ledger.generation === pipe.generation && ledger.child !== pipe.child)
  ) {
    throw new Error("managed owner or generation conflict");
  }
  return ledger;
}
function lookup(state: Ledger, key: ActionKey): Entry | undefined {
  return state.rows.find(({ action }) => action.sender === key.sender && action.id === key.id);
}
function changed(state: Ledger, entry: Entry, patch: Partial<ActionReceipt>): Ledger {
  const seq = state.seq + 1;
  const { reason, detail, failure, ...base } = entry.receipt;
  const receipt = { ...base, ...patch, seq };
  return {
    ...state,
    seq,
    rows: state.rows.map((row) => {
      if (row === entry) {
        return { ...row, receipt };
      }
      return row;
    }),
  };
}
function abandon(state: Ledger, workId: string, activity: DrainState | undefined): Ledger {
  // Entry settles a write, not its turn. Raw writes are applied, never entered;
  // their cancellation fence concerns the queue, not an unobservable turn.
  const settled =
    activity !== undefined && barriers(activity, activity.generation !== state.generation).settlement;
  let next: Ledger = { ...state, cancelled: [...state.cancelled, workId] };
  for (const row of state.rows.filter(
    (candidate) => candidate.action.workId === workId && candidate.receipt.generation === state.generation,
  )) {
    if (row.receipt.outcome === "accepted") {
      next = changed(next, row, { outcome: "refused", reason: "cancelled" });
    } else if (row.receipt.outcome === "uncertain" || (row.receipt.outcome === "entered" && !settled)) {
      next = { ...next, isRetired: true };
    }
  }
  return next;
}
function disposition(state: Ledger, request: Admission): { ledger: Ledger; patch: Partial<ActionReceipt> } {
  const { action, refusal } = request;
  if (refusal !== undefined) {
    return { ledger: state, patch: { outcome: "refused", reason: refusal } };
  }
  if (action.kind === "cancel_work" && action.workId !== undefined) {
    let ledger = abandon(state, action.workId, request.activity);
    const abandoned = ledger.seq - state.seq;
    let dispositionOfWork: "abandoned" | "retire" = "abandoned";
    if (ledger.isRetired) {
      dispositionOfWork = "retire";
      ledger = retire(ledger);
    }
    return {
      ledger,
      patch: {
        outcome: "applied",
        cancellation: {
          workId: action.workId,
          abandoned,
          disposition: dispositionOfWork,
        },
      },
    };
  }
  if (state.isRetired) {
    return { ledger: state, patch: retired(request.retirement) };
  }
  if (action.workId !== undefined && state.cancelled.includes(action.workId)) {
    return { ledger: state, patch: { outcome: "refused", reason: "cancelled" } };
  }
  return { ledger: state, patch: {} };
}
// A cancellation and all the rows it withdraws form one store transaction.
function admit(state: Ledger, request: Admission): { ledger: Ledger; receipt: ActionReceipt } {
  const { action, fingerprint, isWithheld } = request;
  const prior = lookup(state, action);
  if (prior !== undefined) {
    if (prior.fingerprint === fingerprint) {
      return { ledger: state, receipt: prior.receipt };
    }
    const receipt: ActionReceipt = {
      id: action.id,
      sender: action.sender,
      generation: state.generation,
      seq: state.seq,
      outcome: "refused",
      reason: "id_conflict",
    };
    return { ledger: state, receipt };
  }
  const { ledger, patch } = disposition(state, request);
  const seq = ledger.seq + 1;
  const receipt: ActionReceipt = {
    sender: action.sender,
    id: action.id,
    generation: state.generation,
    seq,
    outcome: "accepted",
    ...patch,
  };
  const row = {
    action,
    fingerprint,
    receipt,
    admission: seq,
    ...(isWithheld !== undefined && { isWithheld }),
    ...(request.grant !== undefined && { grant: request.grant }),
  };
  return { ledger: { ...ledger, seq, rows: [...ledger.rows, row] }, receipt };
}

// The write fence is durable *before* entering the driver. Recovery cannot tell a
// crash just before write from one just after, so both need positive evidence.
function fence(
  state: Ledger,
  entry: Entry,
  options: { refusal?: ActionReason | undefined; drain?: ActionReceipt["drain"] } = {},
): Ledger {
  if (entry.receipt.outcome !== "accepted" || !state.rows.includes(entry) || state.isRetired) {
    return state;
  }
  if (options.refusal !== undefined) {
    return changed(state, entry, { outcome: "refused", reason: options.refusal });
  }
  if (options.drain !== undefined) {
    return changed(state, entry, { outcome: "applied", drain: options.drain });
  }
  return changed(state, entry, { outcome: "uncertain", reason: "unconfirmed" });
}
function reconcile(state: Ledger, evidence: Evidence): Ledger {
  const entry = lookup(state, evidence);
  if (entry === undefined || entry.receipt.generation !== evidence.generation) {
    return state;
  }
  const setting = configKey(entry.action.kind);
  if (setting !== undefined && evidence.outcome === "entered") {
    return state;
  }
  if (setting !== undefined && evidence.outcome === "refused") {
    const prior = entry.receipt.failure;
    const failure = evidence.failure ?? { kind: "refused", words: evidence.detail ?? "" };
    if (entry.receipt.outcome === "uncertain" || (prior !== undefined && strongerFailure(prior, failure))) {
      return changed(state, entry, { outcome: "refused", reason: "driver_refused", failure });
    }
    return state;
  }
  if (entry.receipt.outcome !== "uncertain") {
    return state;
  }
  return changed(state, entry, {
    outcome: evidence.outcome,
    ...(evidence.outcome === "refused" && { reason: "driver_refused" as const }),
    ...(evidence.detail !== undefined && { detail: evidence.detail }),
  });
}
function retired(detail: string | undefined): Partial<ActionReceipt> {
  return { outcome: "refused", reason: "retired", ...(detail !== undefined && { detail }) };
}
function retire(state: Ledger, detail?: string): Ledger {
  return { ...withdraw(state, () => true, detail), isRetired: true };
}
/** Refuses what still waits and `isWithdrawn`. */
function withdraw(state: Ledger, isWithdrawn: (row: Entry) => boolean, detail?: string): Ledger {
  let next = state;
  for (const row of state.rows) {
    if (row.receipt.outcome === "accepted" && isWithdrawn(row)) {
      next = changed(next, row, retired(detail));
    }
  }
  return next;
}
const REPLACED = "the program was replaced";
/**
 * Whether the next program is given what the last one never was: a setting its owner asked for of whichever program
 * runs. A message, an answer, and what names a target or a child were meant for the last one. A guest's grant went
 * with it.
 */
function isCarried({ owner }: Ledger, { action, receipt }: Entry): boolean {
  return (
    receipt.outcome === "accepted" &&
    configKey(action.kind) !== undefined &&
    action.sender === owner &&
    action.targetEntity === undefined &&
    action.expectedChild === undefined
  );
}
/** `row` as the next program's. The grant it came with was the last one's; its fingerprint still tells a retry. */
function carried(row: Entry, generation: number): Entry {
  const { grant, ...rest } = row;
  const { action, receipt } = row;
  return {
    ...rest,
    action: { ...action, ...(action.expectedGeneration !== undefined && { expectedGeneration: generation }) },
    receipt: { ...receipt, generation },
  };
}
function replaceGeneration(state: Ledger, pipe: PipeIdentity): Ledger {
  if (pipe.source !== state.source || pipe.generation <= state.generation) {
    return state;
  }
  const { generation } = pipe;
  const next = withdraw(state, (row) => !isCarried(state, row), REPLACED);
  return {
    ...next,
    rows: next.rows.map((row) => {
      if (row.receipt.outcome === "accepted") {
        return carried(row, generation);
      }
      return row;
    }),
    source: pipe.source,
    child: pipe.child,
    generation,
    seq: next.seq + 1,
    isRetired: false,
    cancelled: [],
  };
}
/**
 * What a new receiver goes on with. Whoever asked the last one for something has been told it is gone, so a new program
 * is given none of it. An answer that was withheld from the record cannot be given any more.
 */
function resumed(state: Ledger, pipe: PipeIdentity): Ledger {
  let next: Ledger = { ...state };
  if (pipe.generation > state.generation) {
    next = replaceGeneration(retire(state, REPLACED), pipe);
  }
  for (const row of next.rows) {
    if (row.isWithheld === true && row.receipt.outcome === "accepted") {
      next = changed(next, row, retired("the answer was not kept; give it again"));
    }
  }
  return next;
}

export type { Entry, Evidence, Ledger };
export {
  admit,
  fence,
  initialLedger,
  lookup,
  reconcile,
  recoveredLedger,
  replaceGeneration,
  resumed,
  retire,
};
