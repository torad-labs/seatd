import {
  type Batch,
  type Extension,
  linkCost,
  type ProgramPlan,
  verifyBatch,
  verifyLink,
} from "@seatd/program/reactions";
import { checkChildGrants } from "../../run/attachment-realm.policy.ts";
import type { Cut } from "../../run/reactions.policy.ts";

interface Escrow {
  actions: number;
  children: number;
  proposals: number;
}

interface Proposal {
  revision?: number;
  port: string;
  trigger: string;
  child?: ProgramPlan;
  batch?: Batch;
  subject?: string;
}

function reserve(plan: ProgramPlan, batch?: Batch): Escrow {
  const { extension } = plan.objective;
  if (batch !== undefined) {
    const attempts = batch.slots.length + (batch.completion?.maxReplacements ?? 0);
    return {
      actions: batch.maxActions + attempts * (extension?.maxActions ?? 0),
      children: 1 + attempts * (extension?.maxChildren ?? 0),
      proposals: attempts * (extension?.maxProposals ?? 0),
    };
  }
  return {
    actions: linkCost(plan) + (extension?.maxActions ?? 0),
    children: 1 + (extension?.maxChildren ?? 0),
    proposals: extension?.maxProposals ?? 0,
  };
}

// A nested run draws only on its own escrow. Even a refused proposal inside
// that run cannot consume a sibling's share or renew the ancestor's allowance.
function remaining(limits: Extension, siblings: readonly Escrow[], attempts: number): Escrow {
  let actions = limits.maxActions;
  let children = limits.maxChildren;
  let proposals = limits.maxProposals - attempts;
  for (const prior of siblings) {
    actions -= prior.actions;
    children -= prior.children;
    proposals -= prior.proposals;
  }
  return { actions, children, proposals };
}

function reserveWithin(
  plan: ProgramPlan,
  available: Escrow,
  options: { readonly maxDepth: number; readonly batch?: Batch },
): Escrow {
  const cost = reserve(plan, options.batch);
  if (cost.actions > available.actions || cost.children > available.children) {
    throw new Error("Insufficient child or action budget");
  }
  if (cost.proposals >= available.proposals) {
    throw new Error("Insufficient proposal budget for descendants");
  }
  if ((plan.objective.extension?.maxDepth ?? 0) >= options.maxDepth) {
    throw new Error("Extension depth exceeded");
  }
  return cost;
}

function waiting(cut: Cut, port: string, trigger?: string): void {
  if (cut.phase === "sent" && cut.request?.attachment?.port === port && cut.request.operation === trigger) {
    return;
  }
  if (
    cut.phase !== "waiting" ||
    !cut.frontier?.ports.some((source) => source.id === port) ||
    cut.frontier.mailbox.some(({ fact }) => fact.id === port)
  ) {
    throw new Error("Parent is not waiting for this evidence");
  }
}

function checkTime(plan: ProgramPlan, deadline: number): void {
  if (deadline - Date.now() < plan.objective.timeoutMs) {
    throw new Error("Child no longer fits the parent deadline");
  }
}

interface Parent {
  plan: ProgramPlan;
  cut: Cut;
  revision: number;
  limits: Extension;
  available: Escrow;
}

interface Reservation {
  plan: ProgramPlan;
  batch?: Batch;
  subject?: string;
  revision: number;
  deadline: number;
  escrow: Escrow;
  successor?: string;
}

function admit(parent: Parent, proposal: Proposal): Reservation {
  const { cut, revision, limits, available } = parent;
  const port = limits.ports.find((candidate) => candidate.id === proposal.port);
  if (!port || proposal.revision !== revision) {
    throw new Error("Unknown extension port or stale parent revision");
  }
  waiting(cut, port.id, proposal.trigger);
  const plan = verifyLink(parent.plan, port.id, proposal.child);
  let batch: Batch | undefined;
  if (proposal.batch !== undefined) {
    const verified = verifyBatch(plan, proposal.batch);
    batch = { ...verified, completion: verified.completion ?? {} };
  }
  checkChildGrants(parent.plan.objective, port, plan);
  const escrow = reserveWithin(plan, available, {
    maxDepth: limits.maxDepth,
    ...(batch !== undefined && { batch }),
  });
  // Owned endpoints drain sequentially. A client withdraws its own ticket, never the provider.
  let cleanup = plan.endpoint?.cleanupMs ?? 0;
  for (const cap of plan.caps ?? []) {
    if (cap.kind !== "service" && cap.kind !== "daemon-stream") {
      cleanup += cap.endpoint.cleanupMs;
    }
  }
  let horizon = cut.deadline;
  if (horizon === Number.MAX_SAFE_INTEGER) {
    horizon = Date.now() + parent.plan.objective.timeoutMs;
  }
  const deadline = horizon - port.reserveMs - cleanup;
  checkTime(plan, deadline);
  return {
    plan,
    ...(batch !== undefined && { batch }),
    ...(proposal.subject !== undefined && { subject: proposal.subject }),
    revision,
    deadline,
    escrow,
    ...(port.successor && { successor: port.successor }),
  };
}

interface SettleEscrowOptions {
  readonly consumedActions?: number | undefined;
  readonly isClean: boolean;
}

function settleEscrow(escrow: Escrow, options: SettleEscrowOptions): Escrow {
  if (!options.isClean || options.consumedActions === undefined) {
    return escrow;
  }
  const actions = Math.min(escrow.actions, Math.max(0, options.consumedActions));
  return { ...escrow, actions };
}

function wakeAt(
  ceiling: number,
  child: { started: number; plan: ProgramPlan; settled?: true } | undefined,
): number {
  if (!child || child.settled) {
    return ceiling;
  }
  return Math.min(ceiling, child.started + child.plan.objective.timeoutMs);
}

export type { Escrow, Reservation };
export { admit, checkTime, remaining, reserveWithin, settleEscrow, waiting, wakeAt };
