import type { Live } from "./lifetime.types.ts";
import type { Journal, Receipt, Request } from "./reactions.policy.ts";
import type { FinalizerRecord } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

const FINALIZER_SUCCESS_OUTCOMES = new Set(["check.passed", "terminal.exited", "turn.completed"]);
const FINALIZER_SUCCESS_SUFFIXES = [
  ".passed",
  ".completed",
  ".succeeded",
  ".ok",
  ".done",
  ".clean",
  ".reset",
  ".closed",
  ".released",
  ".stopped",
  ".drained",
];

function isFinalizerSuccessOutcome(outcome: string): boolean {
  if (FINALIZER_SUCCESS_OUTCOMES.has(outcome)) {
    return true;
  }
  return FINALIZER_SUCCESS_SUFFIXES.some((suffix) => outcome.endsWith(suffix));
}

/** Shared LIFO finalizer drain helper used by both single-endpoint and cluster runs. */
async function drainFinalizerStack(options: {
  readonly run: string;
  readonly subject: string;
  readonly journal: Journal;
  readonly binding: Live["binding"];
  resolveAction(entry: FinalizerRecord): string;
  send(request: Request): Promise<Receipt | undefined>;
}): Promise<void> {
  const { run, subject, journal, binding, resolveAction, send } = options;

  async function drainTop(): Promise<void> {
    const { revision, cut } = journal.read(run);
    const draining = (cut.finalizers ?? []).filter((entry: FinalizerRecord) => entry.status === "draining");
    const top = draining.at(-1);
    if (top === undefined) {
      return;
    }
    const actionName = resolveAction(top);
    const payload = JSON.stringify({
      subject,
      ...(top.arguments !== undefined && { arguments: top.arguments }),
    });
    const receipt = await send({
      run,
      operation: JSON.stringify(["onExit", top.id, top.epoch]),
      binding,
      action: actionName,
      payload,
      fingerprint: digest([payload]),
      inputVersion: 1,
      family: top.action,
    });
    if (receipt === undefined || !isFinalizerSuccessOutcome(receipt.outcome)) {
      const got = receipt?.outcome ?? "none";
      throw new Error(`Finalizer ${top.id} (${actionName}) did not succeed (outcome: ${got})`);
    }
    journal.commit(run, revision, { input: { kind: "drainFinalizer", id: top.id }, at: Date.now() });
    return await drainTop();
  }

  await drainTop();
}

export { drainFinalizerStack, isFinalizerSuccessOutcome };
