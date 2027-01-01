import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { requireExecutables } from "../control/native-preflight.adapter.ts";
import { requireBoundServices } from "../control/program-frames.policy.ts";
import { checkMemberGrants } from "../run/attachment-realm.policy.ts";
import { validateProgramInput } from "../run/initial.policy.ts";
import type { Command } from "./program-router.ts";

interface Context {
  rows: Endpoints;
  store: WorkflowStore;
  journal: ReactionStore;
}

function hasManagedCapabilities(plan: Command["plan"]): boolean {
  return (
    plan?.endpoint !== undefined ||
    (plan?.caps !== undefined && plan.caps.length > 0) ||
    (plan?.objective.extension?.ports.length ?? 0) > 0
  );
}

function admit(ctx: Context, command: Command, existing: Lifetime | undefined): Lifetime {
  const { id, plan, subject, ticket } = command;
  if (!(plan && hasManagedCapabilities(plan)) || subject === undefined) {
    throw new Error("Expected managed endpoint");
  }
  const validated = validateProgramInput(plan, { subject, inputFields: command.input });
  checkMemberGrants(plan);
  requireBoundServices(plan);
  if (existing) {
    if (
      existing.terminalSeat !== command.terminalSeat ||
      existing.subject !== validated.subject ||
      JSON.stringify(existing.input ?? null) !== JSON.stringify(validated.inputFields ?? null) ||
      JSON.stringify(existing.plan) !== JSON.stringify(plan) ||
      JSON.stringify(existing.ticket) !== JSON.stringify(ticket)
    ) {
      throw new Error("Conflicting endpoint admission");
    }
    return existing;
  }
  const { store, journal } = ctx;
  if (store.isRemoved(id) || store.list().some((entry) => entry.id === id) || journal.list().includes(id)) {
    throw new Error("Run ID already in use");
  }
  requireExecutables(plan.objective);
  const row: Lifetime = {
    run: id,
    key: crypto.randomUUID(),
    plan,
    subject: validated.subject,
    ...(validated.inputFields !== undefined && { input: validated.inputFields }),
    started: Date.now(),
    ...(command.terminalSeat !== undefined && { terminalSeat: command.terminalSeat }),
    ...(ticket && { ticket }),
  };
  ctx.rows.save(row);
  return row;
}

export { admit, hasManagedCapabilities };
