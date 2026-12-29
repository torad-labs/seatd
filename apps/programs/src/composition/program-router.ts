/**
 * Offline program store router and deterministic fixture simulator (`simulateProgram`).
 *
 * Handles offline `--program-root` store initialization, drain-copy snapshots, and single-run
 * reduction for plans without managed daemon endpoints. Managed capability runs route through
 * `runCoordinator` (`run-coordinator.ts`) under `programHost`.
 */
import type { Batch, Fields, ProgramPlan, Ticket } from "@seatd/program/reactions";
import { privateProgramRoot, verifyRoot } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import {
  fenceDrainedInPlace,
  fenced,
  historical,
  inventory,
  requireDrained,
} from "../adapters/sqlite/drain.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import type { ServiceLive } from "../run/lifetime.types.ts";
import { drive, launch } from "../run/program.service.ts";
import { programStatus } from "../run/program-status.policy.ts";
import { type History, type Receipt, replay } from "../run/reactions.policy.ts";
import type { Input } from "../run/reactions.types.ts";
import { admittedServices } from "../run/service-ticket.policy.ts";
import { copyForDrain } from "./drain.ts";
import { acquire } from "./platform.ts";

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/u;

type Journal = ReactionStore;
interface Command {
  terminalSeat?: string;
  batch?: Batch;
  ticket?: Ticket;
  slotId?: string;
  originalRun?: string;
  projection?: { consumer: string; through: number };
  action: string;
  id: string;
  plan?: ProgramPlan;
  subject?: string;
  receipt?: Receipt;
  observation?: Observation;
  awakeable?: {
    readonly awakeableId: string;
    readonly payload: Fields;
    readonly callbackToken?: string;
  };
  keyed?: {
    readonly eventId?: string;
    readonly scope: string;
    readonly key: string;
    readonly event: string;
    readonly payload: Fields;
  };
  workspace?: string;
  /**
   * What to do when a failed cleanup still holds what this needs: stop those tools and take it, wait,
   * or `ask`, which a request from outside means when it names neither. A run started from inside
   * names nothing: nobody is there to ask, so it waits.
   */
  onHeld?: "take" | "wait" | "ask";
}

function initialize(path: string, source: string): unknown {
  if (source) {
    using db = historical(`${verifyRoot(source)}/workflows.sqlite`);
    using copy = copyForDrain({ db }, path);
    return inventory(copy);
  }
  using blank = new WorkflowStore(":memory:");
  using copy = copyForDrain(blank, path);
  return inventory(copy);
}

function begin(store: WorkflowStore, journal: Journal, command: Command): void {
  const { id, plan, subject } = command;
  if (!plan || subject === undefined || !id) {
    throw new Error("Expected a plan, subject and run ID");
  }
  if (!IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  if (new Batches(store).read(id)) {
    throw new Error("Run ID belongs to a batch");
  }
  if (store.isRemoved(id) || store.list().some((row) => row.id === id)) {
    throw new Error("Run ID belongs to historical evidence");
  }
  let launchId = crypto.randomUUID().toString();
  if (journal.list().includes(id)) {
    launchId = journal.admission(id).binding.launch;
  }
  journal.admit(launch({ plan, input: subject, run: id }, launchId), Date.now());
}

/** The journal input for the callback or keyed event a command carries. */
function inputOf({ action, awakeable, keyed }: Command): Input | undefined {
  if (action === "awakeable" && awakeable !== undefined) {
    const { callbackToken, awakeableId, payload } = awakeable;
    return { kind: "awake", token: callbackToken ?? awakeableId, payload };
  }
  if (action === "keyed" && keyed !== undefined) {
    const { scope, key, event, eventId, payload } = keyed;
    return { kind: "keyed", scope, key, event, ...(eventId !== undefined && { eventId }), payload };
  }
}

function applyDirectInput(journal: Journal, command: Command, version: number): void {
  const { id, action, observation } = command;
  if (action === "cancel") {
    journal.capture(id, { input: { kind: "invalidate", reason: "cancelled", version }, at: Date.now() });
  }
  if (observation) {
    journal.capture(id, { input: { kind: "observe", fact: observation }, at: Date.now() });
  }
  const input = inputOf(command);
  if (input !== undefined) {
    journal.commit(id, journal.read(id).revision, { input, at: Date.now() });
  }
}

async function execute(store: WorkflowStore, command: Command): Promise<unknown> {
  const { id, action, receipt } = command;
  if (!fenced(store.db)) {
    throw new Error("Not an isolated program store; initialize a private root first");
  }
  const audit = inventory(store);
  if (action === "inventory") {
    return audit;
  }
  if (action === "archive") {
    return store.read(id);
  }
  if (audit.blockers.length > 0) {
    throw new Error("Drain the original workflows and make a new copy");
  }
  const journal = new ReactionStore(store);
  if (action === "list") {
    return journal.list();
  }
  if (command.batch || command.slotId !== undefined || command.projection || command.action === "cursors") {
    throw new Error("Use the authenticated program host");
  }
  if (command.plan?.endpoint || new Endpoints(store).read(id)) {
    throw new Error("Managed endpoints require the authenticated program host");
  }
  if (action === "run") {
    begin(store, journal, command);
  }
  if (action === "show") {
    const history = journal.history(id);
    const state = journal.read(id);
    return { history, ...state, ...(history.admission.objective.mode && programStatus(state.cut)) };
  }
  if (action === "replay") {
    return replay(journal.history(id));
  }
  const { binding, version } = journal.admission(id);
  applyDirectInput(journal, command, version);
  return await drive(journal, id, {
    binding,
    now: Date.now,
    isRecovery: action === "recover" || action === "reconcile",
    ...(receipt && { receipt }),
  });
}

/** Under the writer lease, publish a missing image or fence a drained store in place.
 * Refuses an existing store that still has active v1 workflow blockers. */
async function preparePrograms(path: string): Promise<void> {
  if (!(await Bun.file(path).exists())) {
    initialize(path, "");
    return;
  }
  {
    using db = historical(path);
    if (fenced(db)) {
      return;
    }
    requireDrained(db);
  }
  using store = new WorkflowStore(path);
  fenceDrainedInPlace(store);
}

/** A root has a single writer. A copied graph is only ever read by this host. */
async function programs(directory: string, command: Command): Promise<unknown> {
  const creating = command.action === "init" || (command.action === "run" && !command.plan?.endpoint);
  let root: string;
  if (creating) {
    root = privateProgramRoot(directory);
  } else {
    root = verifyRoot(directory);
  }
  const path = `${root}/workflows.sqlite`;
  const lease = acquire(root);
  try {
    if (command.action === "drain-copy") {
      return initialize(path, command.id);
    }
    if (!(creating || (await Bun.file(path).exists()))) {
      throw new Error(
        "Use seatd run --program-root DIR for offline work or seatd --root DIR run for managed endpoints",
      );
    }
    await preparePrograms(path);
    using store = new WorkflowStore(path);
    if (command.action === "init") {
      return inventory(store);
    }
    return await execute(store, command);
  } finally {
    lease.release();
  }
}

interface Fixture {
  selections?: readonly string[];
  subject: string;
  observations?: readonly Observation[];
  reports: readonly Omit<Receipt, "request">[];
}

async function simulateProgram(plan: ProgramPlan, fixture: Fixture): Promise<History> {
  using store = new WorkflowStore(":memory:");
  const journal = new ReactionStore(store);
  const run = "simulation";
  const draft = launch({ plan, input: fixture.subject, run }, "simulation");
  const providers: Record<string, ServiceLive> = {};
  for (const cap of plan.caps ?? []) {
    if (cap.kind === "service" && cap.serviceId !== undefined) {
      providers[cap.id] = {
        kind: "service",
        serviceId: cap.serviceId,
        revision: cap.snapshot ?? cap.revision,
        ticketId: `simulation:${cap.id}`,
        binding: draft.binding,
      };
    }
  }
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

async function runOrdinary(
  store: WorkflowStore,
  journal: Journal,
  changed: (run: string) => void,
  command: Command,
): Promise<unknown> {
  const result = await execute(store, command);
  if (command.id && !["show", "replay", "archive"].includes(command.action)) {
    changed(command.id);
    const { cut } = journal.read(command.id);
    if (cut.phase === "closed") {
      return { cut };
    }
  }
  return result;
}

export type { Command };
export { IDENTIFIER, inputOf, preparePrograms, programs, runOrdinary, simulateProgram };
