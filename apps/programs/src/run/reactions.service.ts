import { nextEvidence } from "./evidence.policy.ts";
import type { Binding, Cut, Journal, Receipt, Request } from "./reactions.policy.ts";

interface Claim {
  readonly serviceLaunch?: Binding;
  readonly turn?: string | null;
}
interface Checker {
  /** Supplied by the trusted binding, never by the rule. Undefined after revocation. */
  current(): Binding | undefined;
  /** Pin protocol evidence and any shared service launch in the winning claim. */
  beforeClaim?(request: Request): Promise<Claim | undefined>;
  send(request: Request): Promise<Receipt | undefined>;
  lookup(request: Request, mode?: "recorded"): Promise<Receipt | undefined>;
}

function waitForInput(
  journal: Journal,
  run: string,
  { cut, revision, time }: { cut: Cut; revision: number; time: number },
): void {
  if (time >= cut.deadline) {
    journal.commit(run, revision, { input: { kind: "expire" }, at: time });
  } else if (cut.phase === "waiting" && cut.frontier && nextEvidence(cut.frontier)) {
    journal.commit(run, revision, { input: { kind: "reduce" }, at: time });
  }
}
/** Compare-and-swap still fences the old send. A concurrent event cannot erase its evidence. */
function accept(
  journal: Journal,
  run: string,
  { revision, receipt, at }: { revision: number; receipt: Receipt; at: number },
): void {
  if (journal.commit(run, revision, { input: { kind: "receipt", receipt }, at })) {
    return;
  }
  const current = journal.read(run);
  if (current.cut.phase === "sent" && current.cut.request?.operation === receipt.request.operation) {
    journal.commit(run, current.revision, { input: { kind: "receipt", receipt }, at });
  } else {
    journal.commit(run, current.revision, {
      input: { kind: "lateReceipt", receipt, dispatch: revision },
      at,
    });
  }
}

async function awaitRetryBackoff(
  cut: Cut,
  now: () => number,
  waitUntil: ((timestampMs: number) => Promise<void>) | undefined,
): Promise<{ readonly isReady: boolean; readonly at: number }> {
  const initialAt = now();
  if (
    cut.phase !== "committed" ||
    cut.retry === undefined ||
    initialAt >= cut.retry.notBefore ||
    initialAt >= cut.deadline
  ) {
    return { isReady: true, at: initialAt };
  }
  if (!waitUntil) {
    return { isReady: false, at: initialAt };
  }
  const targetMs = Math.min(cut.retry.notBefore, cut.deadline);
  await waitUntil(targetMs);
  const afterWait = now();
  return { isReady: afterWait >= cut.retry.notBefore || afterWait >= cut.deadline, at: afterWait };
}

/** A transport error leaves a durable claim. Even a crash just before send requires reconciliation. */
async function progress(
  journal: Journal,
  run: string,
  {
    checker,
    now,
    evidence = journal,
    waitUntil,
  }: {
    checker: Checker;
    now(): number;
    evidence?: Journal;
    waitUntil?(timestampMs: number): Promise<void>;
  },
): Promise<void> {
  const { revision, cut } = journal.read(run);
  if (cut.phase === "closed") {
    return;
  }
  if (["waiting", "choosing"].includes(cut.phase)) {
    waitForInput(journal, run, { cut, revision, time: now() });
    return;
  }
  if (cut.phase === "pending" || cut.phase === "answered") {
    journal.commit(run, revision, { input: { kind: "reduce" }, at: now() });
    return;
  }
  const { request } = cut;
  if (!request) {
    throw new Error(`Missing outbox for ${run}`);
  }
  const backoff = await awaitRetryBackoff(cut, now, waitUntil);
  if (!backoff.isReady) {
    return;
  }
  const { at } = backoff;
  if (at >= cut.deadline) {
    let expiredKind: "expire" | "unknown" = "unknown";
    if (cut.phase === "committed") {
      expiredKind = "expire";
    }
    journal.commit(run, revision, { input: { kind: expiredKind }, at });
    return;
  }
  if (request.attachment) {
    throw new Error("A managed parent must drive this attachment");
  }
  const { binding } = request;
  if (JSON.stringify(checker.current()) !== JSON.stringify(binding)) {
    throw new Error(`Check binding is no longer current for ${run}`);
  }
  if (cut.phase === "sent") {
    const receipt = await checker.lookup(request);
    if (receipt) {
      accept(evidence, run, { revision: cut.cause, receipt, at: now() });
    } else {
      journal.commit(run, revision, { input: { kind: "unknown" }, at: now() });
    }
    return;
  }
  return send(journal, run, { at, binding, request, revision, checker, now, evidence });
}
async function send(
  journal: Journal,
  run: string,
  {
    at,
    binding,
    request,
    revision,
    checker,
    now,
    evidence,
  }: {
    at: number;
    binding: Binding;
    request: Request;
    revision: number;
    checker: Checker;
    now(): number;
    evidence: Journal;
  },
): Promise<void> {
  let claimTime = at;
  let claim: Claim | undefined;
  if (checker.beforeClaim) {
    claim = await checker.beforeClaim(request);
    claimTime = now();
    if (claimTime >= journal.read(run).cut.deadline) {
      journal.commit(run, revision, { input: { kind: "expire" }, at: claimTime });
      return;
    }
  }
  const claimed = journal.commit(run, revision, {
    input: { kind: "dispatch", binding, ...(claim?.turn !== undefined && { turn: claim.turn }) },
    at: claimTime,
    serviceLaunch: claim?.serviceLaunch,
  });
  if (!claimed) {
    return;
  }
  const receipt = await checker.send(request);
  if (receipt) {
    accept(evidence, run, { revision: revision + 1, receipt, at: now() });
  }
}

export type { Checker, Claim };
export { progress };
