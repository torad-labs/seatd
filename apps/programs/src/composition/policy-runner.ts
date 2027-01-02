import type { PolicyRunner } from "@seatd/program/reactions";
import { Choices } from "../adapters/sqlite/choices.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { committedChoicePolicy } from "../run/choice.policy.ts";
import { drive } from "../run/program.service.ts";
import type { Admission, Cut, Menu, Receipt } from "../run/reactions.types.ts";
import { executePolicyRunner, type PolicyInvokeOptions, type PolicyPlace } from "./policy-runner-dispatch.ts";

function errorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function logShadowFailure(message: string): void {
  void Bun.stderr.write(message).catch(reportError);
}

class PolicyRunnerRuntime {
  private readonly store: WorkflowStore;
  private readonly journal: ReactionStore;
  private readonly choices: Choices;
  private readonly place: PolicyPlace;
  private readonly scannedSeq = new Map<string, number>();
  private readonly dispatchedShadows = new Set<string>();
  private readonly pendingShadows = new Map<string, Set<Promise<void>>>();

  constructor(store: WorkflowStore, place: PolicyPlace) {
    this.store = store;
    this.journal = new ReactionStore(store);
    this.choices = new Choices(store);
    this.place = place;
  }

  private hasRecordedAnswer(run: string, revision: number): boolean {
    return (
      this.store.db
        .query("SELECT 1 FROM policy_answers WHERE run=? AND revision=? LIMIT 1")
        .get(run, revision) !== null
    );
  }

  scanShadow(run: string, invoke: PolicyInvokeOptions): void {
    if (!this.journal.list().includes(run)) {
      return;
    }
    const history = this.journal.history(run);
    const previousSeq = this.scannedSeq.get(run) ?? 0;
    const latestSeq = history.entries.at(-1)?.seq ?? 0;
    if (latestSeq <= previousSeq) {
      return;
    }
    this.scannedSeq.set(run, latestSeq);
    for (const entry of history.entries) {
      if (entry.seq > previousSeq) {
        this.maybeDispatchShadowEntry(run, history.admission, { cut: entry.cut, seq: entry.seq, invoke });
      }
    }
  }

  private launchShadowTask(
    run: string,
    admission: Admission,
    options: {
      readonly runner: PolicyRunner;
      readonly menu: Menu;
      readonly seq: number;
      readonly invoke: PolicyInvokeOptions;
    },
  ): void {
    const { runner, menu, seq, invoke } = options;
    let bucket = this.pendingShadows.get(run);
    if (!bucket) {
      bucket = new Set();
      this.pendingShadows.set(run, bucket);
    }
    const activeBucket = bucket;
    const task = executePolicyRunner(runner, admission, { menu, place: this.place, invoke })
      .then((answer) => {
        const selection = {
          run: menu.run,
          decision: menu.decision,
          revision: menu.revision,
          checkpoint: menu.checkpoint,
          option: answer.option,
        };
        this.choices.recordShadow(
          {
            id: run,
            selection,
            ...(answer.servedCheckpoint !== undefined && { servedCheckpoint: answer.servedCheckpoint }),
          },
          menu.role,
        );
      })
      .catch((error: unknown) => {
        logShadowFailure(
          `Shadow policy runner failed for ${JSON.stringify(run)}@${seq}: ${errorReason(error)}\n`,
        );
      })
      .finally(() => {
        activeBucket.delete(task);
        if (activeBucket.size === 0) {
          this.pendingShadows.delete(run);
        }
      });
    activeBucket.add(task);
  }

  private maybeDispatchShadowEntry(
    run: string,
    admission: Admission,
    options: { readonly cut: Cut; readonly seq: number; readonly invoke: PolicyInvokeOptions },
  ): void {
    const { cut, seq, invoke } = options;
    const menu = cut.choice;
    if (!(menu && menu.policyMode === "shadow" && menu.revision === seq)) {
      return;
    }
    const key = `${run}:${seq}`;
    if (this.dispatchedShadows.has(key) || this.hasRecordedAnswer(run, seq)) {
      return;
    }
    const active = committedChoicePolicy(admission.plan.objective, cut, { ruleId: menu.decision });
    const runner = active?.runner;
    if (!runner) {
      return;
    }
    this.dispatchedShadows.add(key);
    this.launchShadowTask(run, admission, { runner, menu, seq, invoke });
  }

  async stepModel(
    run: string,
    options: { readonly invoke: PolicyInvokeOptions; onCommitted?(id: string): void },
  ): Promise<boolean> {
    const { invoke, onCommitted } = options;
    const { cut } = this.journal.read(run);
    const menu = cut.choice;
    if (!(cut.phase === "choosing" && menu && menu.policyMode === "model")) {
      return false;
    }
    const admission = this.journal.admission(run);
    const active = committedChoicePolicy(admission.plan.objective, cut, { ruleId: menu.decision });
    const runner = active?.runner;
    if (!runner) {
      return false;
    }
    const effectiveDeadline = Math.min(invoke.deadline, cut.deadline);
    const answer = await executePolicyRunner(runner, admission, {
      menu,
      place: this.place,
      invoke: { ...invoke, deadline: effectiveDeadline },
    });
    const servedCheckpoint = answer.servedCheckpoint ?? menu.checkpoint;
    const selection = {
      run: menu.run,
      decision: menu.decision,
      revision: menu.revision,
      checkpoint: menu.checkpoint,
      option: answer.option,
    };
    this.choices.submit({ id: run, action: "select", selection, servedCheckpoint }, menu.role);
    onCommitted?.(run);
    return true;
  }

  async drainShadows(run: string, signal?: AbortSignal): Promise<void> {
    const tasks = this.pendingShadows.get(run);
    if (tasks === undefined || tasks.size === 0 || signal?.aborted === true) {
      return;
    }
    await Promise.allSettled([...tasks]);
  }
}

async function stepActivePolicies(
  policyRunner: PolicyRunnerRuntime | undefined,
  run: string,
  options: { readonly cut: Cut; readonly invoke: PolicyInvokeOptions; onCommitted(id: string): void },
): Promise<boolean> {
  if (!policyRunner) {
    return false;
  }
  policyRunner.scanShadow(run, options.invoke);
  if (options.cut.phase !== "choosing") {
    return false;
  }
  return await policyRunner.stepModel(run, { invoke: options.invoke, onCommitted: options.onCommitted });
}

async function advanceOrdinaryStep(
  journal: ReactionStore,
  id: string,
  options: {
    readonly binding: ReturnType<ReactionStore["admission"]>["binding"];
    readonly policyRunner: PolicyRunnerRuntime;
    readonly signal: AbortSignal;
    readonly currentStep: Awaited<ReturnType<typeof drive>>;
  },
): Promise<Awaited<ReturnType<typeof drive>>> {
  const { binding, policyRunner, signal, currentStep } = options;
  const invoke = { deadline: currentStep.cut.deadline, signal };
  policyRunner.scanShadow(id, invoke);
  if (currentStep.cut.phase !== "choosing") {
    return currentStep;
  }
  const didStep = await policyRunner.stepModel(id, { invoke });
  if (!didStep) {
    return currentStep;
  }
  const nextStep = await drive(journal, id, { binding, now: Date.now, isRecovery: false });
  return await advanceOrdinaryStep(journal, id, { ...options, currentStep: nextStep });
}

/** Where an ordinary run's policy runners work: the caller's folder, for the program root its store is in. */
function ordinaryPlace({ db }: WorkflowStore): PolicyPlace {
  const { filename } = db;
  return {
    cwd: process.cwd(),
    ...(filename.startsWith("/") && { root: filename.slice(0, filename.lastIndexOf("/")) }),
  };
}

async function driveOrdinaryWithPolicies(
  store: WorkflowStore,
  journal: ReactionStore,
  options: { readonly id: string; readonly isRecovery: boolean; readonly receipt?: Receipt },
): Promise<Awaited<ReturnType<typeof drive>>> {
  const { id, isRecovery, receipt } = options;
  const { binding } = journal.admission(id);
  const policyRunner = new PolicyRunnerRuntime(store, ordinaryPlace(store));
  const abortController = new AbortController();
  const initialStep = await drive(journal, id, {
    binding,
    now: Date.now,
    isRecovery,
    ...(receipt && { receipt }),
  });
  const settledStep = await advanceOrdinaryStep(journal, id, {
    binding,
    policyRunner,
    signal: abortController.signal,
    currentStep: initialStep,
  });
  await policyRunner.drainShadows(id, abortController.signal);
  return settledStep;
}

export type { PolicyInvokeOptions } from "./policy-runner-dispatch.ts";
export { driveOrdinaryWithPolicies, PolicyRunnerRuntime, stepActivePolicies };
