import type { Fields, ProgramPlan } from "@seatd/program/reactions";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { validateProgramInput } from "../run/initial.policy.ts";
import type { ServiceLive } from "../run/lifetime.types.ts";
import { drive, launch } from "../run/program.service.ts";
import type { History, Receipt } from "../run/reactions.policy.ts";
import { admittedServices } from "../run/service-ticket.policy.ts";

interface SimulationFixture {
  selections?: readonly string[];
  subject: string;
  input?: Fields;
  observations?: readonly Observation[];
  reports: readonly Omit<Receipt, "request">[];
}

function simulationServiceProviders(
  plan: ProgramPlan,
  binding: ReturnType<typeof launch>["binding"],
): Record<string, ServiceLive> {
  const providers: Record<string, ServiceLive> = {};
  for (const cap of plan.caps ?? []) {
    if (cap.kind === "service" && cap.serviceId !== undefined) {
      const revision = cap.snapshot ?? cap.revision;
      providers[cap.id] = {
        kind: "service",
        serviceId: cap.serviceId,
        revision,
        ticketId: `simulation:${cap.id}`,
        binding,
      };
    }
  }
  return providers;
}

async function runSimulatedProgram(plan: ProgramPlan, fixture: SimulationFixture): Promise<History> {
  using store = new WorkflowStore(":memory:");
  const journal = new ReactionStore(store);
  const run = "simulation";
  const validated = validateProgramInput(plan, { subject: fixture.subject, inputFields: fixture.input });
  const draft = launch(
    {
      plan,
      input: validated.subject,
      ...(validated.inputFields !== undefined && { inputFields: validated.inputFields }),
      run,
    },
    "simulation",
  );
  const providers = simulationServiceProviders(plan, draft.binding);
  const admission = { ...draft, ...admittedServices(plan, providers) };
  journal.admit(admission, 0);
  for (const fact of fixture.observations ?? []) {
    journal.capture(run, { input: { kind: "observe", fact }, at: 0 });
  }
  const options = { binding: admission.binding, now: (): number => 0, isRecovery: false };
  const selections = [...(fixture.selections ?? [])];
  async function step(receipt?: Receipt): Promise<Awaited<ReturnType<typeof drive>>> {
    let current = await drive(journal, run, { ...options, ...(receipt && { receipt }) });
    if (current.cut.phase === "choosing" && current.cut.choice) {
      const { decision, checkpoint, revision } = current.cut.choice;
      const option = selections.shift();
      if (!option) {
        throw new Error("Missing simulated selection");
      }
      const selection = { run, decision, checkpoint, revision, option };
      journal.commit(run, revision, { input: { kind: "select", actor: "host", selection }, at: 0 });
      current = await drive(journal, run, options);
    }
    return current;
  }
  const reply = await fixture.reports.reduce(async (prior, report) => {
    const current = await prior;
    if (!current.dispatch) {
      throw new Error("Extra report with no matching operation");
    }
    return await step({ ...report, request: current.dispatch });
  }, step());
  if (reply.cut.phase !== "closed" || selections.length > 0) {
    throw new Error("Incomplete simulation");
  }
  return journal.history(run);
}

export type { SimulationFixture };
export { runSimulatedProgram };
