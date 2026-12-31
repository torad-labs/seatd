import type { Fields } from "@seatd/program/reactions";
import { claim } from "./finalizer-claim.policy.ts";
import type { Binding, Journal, Receipt } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import type { FinalizerRecord } from "./reactions.types.ts";

interface DrainOptions {
  readonly run: string;
  readonly journal: Journal;
  readonly checker: Checker;
  bindingFor(entry: FinalizerRecord): Binding;
}

interface Application {
  readonly revision: number;
  readonly receipt: Receipt | undefined;
}

// A committed claim may already have mutated the endpoint, even if no reply survived.
async function applyFinalizer(
  options: DrainOptions,
  top: FinalizerRecord,
  context: { readonly revision: number; readonly values: Fields | undefined },
): Promise<Application> {
  const { run, journal, checker } = options;
  const { revision, values } = context;
  const binding = options.bindingFor(top);
  if (top.request) {
    if (JSON.stringify(binding) !== JSON.stringify(top.request.binding)) {
      throw new Error(`Finalizer ${top.id} binding changed`);
    }
    return { revision, receipt: await checker.lookup(top.request) };
  }
  // Preflight the exact frozen request before recording an irreversible send claim.
  const admission = journal.admission(run);
  const candidate = claim(admission, top, { binding, values });
  const preflight = await checker.beforeClaim?.(candidate);
  const current = journal.read(run);
  const pending = current.cut.finalizers?.findLast((entry) => entry.status === "draining");
  if (
    !(
      pending &&
      Bun.deepEquals(pending, top) &&
      Bun.deepEquals(claim(admission, pending, { binding, values: current.cut.values }), candidate)
    )
  ) {
    throw new Error(`Finalizer ${top.id} changed during preflight`);
  }
  const claimed = journal.commit(run, current.revision, {
    input: { kind: "claimFinalizer", id: top.id, binding },
    at: Date.now(),
    serviceLaunch: preflight?.serviceLaunch,
  });
  const request = claimed?.finalizers?.find((entry) => entry.id === top.id)?.request;
  if (!request) {
    throw new Error(`Lost finalizer claim for ${top.id}`);
  }
  return { revision: current.revision + 1, receipt: await checker.send(request) };
}

function failed(top: FinalizerRecord, outcome: string): Error {
  return new Error(`Finalizer ${top.id} (${top.action}) did not succeed (outcome: ${outcome})`);
}

async function drainFinalizerStack(options: DrainOptions): Promise<void> {
  const { run, journal } = options;
  const { revision, cut } = journal.read(run);
  const top = cut.finalizers?.findLast((entry) => entry.status === "draining");
  if (!top) {
    return;
  }
  if (top.receipt || cut.cleanup === "failed") {
    throw failed(top, top.receipt?.outcome ?? "none");
  }
  const application = await applyFinalizer(options, top, { revision, values: cut.values });
  const { receipt } = application;
  if (!receipt) {
    throw failed(top, "none");
  }
  const input = { kind: "drainFinalizer", id: top.id, receipt } as const;
  const at = Date.now();
  let result = journal.commit(run, application.revision, { input, at });
  if (!result) {
    // Capturing newer evidence can invalidate the business result during cleanup.
    // Rebase the receipt only, never the mutation, and only onto its own open claim.
    const current = journal.read(run);
    const pending = current.cut.finalizers?.findLast((entry) => entry.status === "draining");
    if (pending?.id === top.id && !pending.receipt && Bun.deepEquals(pending.request, receipt.request)) {
      result = journal.commit(run, current.revision, { input, at });
    }
  }
  if (!result) {
    throw new Error(`Lost finalizer revision for ${top.id}`);
  }
  if (result.finalizers?.some((entry) => entry.id === top.id && entry.status !== "drained")) {
    throw failed(top, receipt.outcome);
  }
  return await drainFinalizerStack(options);
}

export { drainFinalizerStack };
