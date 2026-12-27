import { nextEvidence } from "./evidence.policy.ts";
import type { Binding, Cut, Journal, Receipt, Request } from "./reactions.policy.ts";

interface Checker {
  /** Supplied by the trusted binding, never by the rule. Undefined after revocation. */
  current(): Binding | undefined;
  send(request: Request): Promise<Receipt | undefined>;
  lookup(request: Request): Promise<Receipt | undefined>;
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
/** A transport error leaves a durable claim. Even a crash just before send requires reconciliation. */
async function progress(
  journal: Journal,
  run: string,
  { checker, now }: { checker: Checker; now(): number },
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
  const at = now();
  if (at >= cut.deadline) {
    if (cut.phase === "committed") {
      journal.commit(run, revision, { input: { kind: "expire" }, at });
      return;
    }

    journal.commit(run, revision, { input: { kind: "unknown" }, at });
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
      journal.commit(run, revision, { input: { kind: "receipt", receipt }, at: now() });
    } else {
      journal.commit(run, revision, { input: { kind: "unknown" }, at: now() });
    }
    return;
  }
  const claimed = journal.commit(run, revision, { input: { kind: "dispatch", binding }, at });
  if (!claimed) {
    return;
  }
  const receipt = await checker.send(request);
  if (receipt) {
    journal.commit(run, revision + 1, { input: { kind: "receipt", receipt }, at: now() });
  }
}

export type { Checker };
export { progress };
