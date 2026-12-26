import type { Binding, Journal, Receipt, Request } from "./reactions.policy.ts";

interface Checker {
  /** Supplied by the trusted binding, never by the rule. Undefined after revocation. */
  current(): Binding | undefined;
  send(request: Request): Promise<Receipt>;
  lookup(request: Request): Promise<Receipt | undefined>;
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
  if (cut.phase === "pending" || cut.phase === "answered") {
    journal.commit(run, revision, { input: { kind: "reduce" }, at: now() });
    return;
  }
  const { request } = cut;
  if (!request) {
    throw new Error(`Missing outbox for ${run}`);
  }
  const at = now();
  if (cut.phase === "committed" && at >= cut.deadline) {
    journal.commit(run, revision, { input: { kind: "expire" }, at });
    return;
  }
  if (cut.phase === "sent" && at >= cut.deadline) {
    journal.commit(run, revision, { input: { kind: "unknown" }, at });
    return;
  }
  const binding = checker.current();
  if (!binding || JSON.stringify(binding) !== JSON.stringify(request.binding)) {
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
  if (claimed) {
    const receipt = await checker.send(request);
    journal.commit(run, revision + 1, { input: { kind: "receipt", receipt }, at: now() });
  }
}

export type { Checker };
export { progress };
