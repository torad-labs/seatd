import { compose, fragment } from "@seatd/workflow/fragments";
import {
  type CheckObjective,
  type Contract,
  type Controller,
  type Endpoint,
  on,
  program,
  reduce,
  type Source,
  spec,
} from "@seatd/workflow/program";

interface Trial {
  readonly id: string;
  readonly caseId: string;
  readonly attempt: string;
  readonly seed: string;
  readonly worldVersion: string;
  readonly evidenceVersion: string;
}

interface Recipe {
  readonly name: string;
  readonly trials: readonly Trial[];
  readonly capacity: number;
  readonly maxSteps: number;
  readonly timeoutMs: number;
  readonly endpoint: Endpoint;
}

interface Slot {
  readonly id: string;
  readonly subject: string;
}

interface Project {
  readonly source: Source;
  readonly objective: CheckObjective;
  readonly batch: {
    readonly version: 1;
    readonly slots: readonly Slot[];
    readonly capacity: number;
    readonly maxActions: number;
  };
}

interface Receipt extends Slot {
  readonly evidence: string;
  readonly observationVersion: string;
  readonly end: "terminated" | "truncated";
  readonly cleaned: true;
  readonly reward: number;
}

const maxRequests = 64;
const closed = { evidence: "string", observationVersion: "string", end: "string" } as const;
const observation = { epoch: "string", observationVersion: "string" } as const;

function wrap(instance: string, source: Source): Source {
  return compose(instance, [fragment(instance, source)]);
}

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function present(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function slotsFor(recipe: Recipe): Slot[] {
  const ids = new Set<string>();
  return recipe.trials.map(({ id, caseId, attempt, seed, worldVersion, evidenceVersion }) => {
    if (ids.has(id) || ![id, caseId, attempt, seed, worldVersion, evidenceVersion].every(present)) {
      throw new Error(`Invalid or duplicate trial: ${id}`);
    }
    ids.add(id);
    const subject = JSON.stringify({
      batch: recipe.name,
      id,
      caseId,
      attempt,
      seed,
      worldVersion,
      evidenceVersion,
      maxSteps: recipe.maxSteps,
    });
    return { id, subject };
  });
}

function project(recipe: Recipe, source: Source, request: { action: string; contract: Contract }): Project {
  const { action, contract } = request;
  const { capacity, maxSteps, timeoutMs, endpoint } = recipe;
  const bounds = [capacity, maxSteps, timeoutMs, recipe.trials.length];
  if (!bounds.every(positive) || contract.limit > maxRequests) {
    throw new Error("Expected nonempty trials and bounded capacity, duration and steps");
  }
  const slots = slotsFor(recipe);
  const maxActions = slots.length * contract.limit;
  return {
    source,
    objective: { action, timeoutMs, endpoint, contract },
    batch: { version: 1, capacity, slots, maxActions },
  };
}

function start(action: string): Controller {
  return on({ id: "begin", when: "program.started" }, ({ request }) =>
    request(action, { subject: "subject" }),
  );
}

function failed(when: string): Controller {
  return on({ id: `fail.${when}`, when }, ({ stop }) => stop("failure"));
}

const remember = reduce({ id: "pin", when: "program.started" }, { subject: "subject" });
const finish = on({ id: "complete", when: "closed" }, ({ stop }) => stop("success"));

/** One request per trial. The native binding enforces the step bound in its pinned subject. */
function native(recipe: Recipe): Project {
  const source = program({
    name: recipe.name,
    initial: { subject: "" },
    reducers: [remember],
    rules: [start("episode"), finish, failed("interrupted")],
  });
  const contract = spec({
    scope: recipe.name,
    limit: 1,
    proof: "closed",
    effects: { episode: { input: { subject: "string" }, outcomes: { closed, interrupted: {} } } },
  });
  return project(recipe, source, { action: "episode", contract });
}

function reset(): Controller {
  return start("reset");
}

/** Both fresh and subsequent observations pin the exact epoch and revision consumed by the step. */
function step(when: "ready" | "advanced"): Controller {
  return on({ id: `act.${when}`, when }, ({ request }) =>
    request("step", { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" }),
  );
}

function interactive(recipe: Recipe): Project {
  const patch = { observationVersion: "observationVersion" };
  const source = program({
    name: recipe.name,
    initial: { subject: "", epoch: "", observationVersion: "" },
    reducers: [
      remember,
      reduce({ id: "baseline", when: "ready" }, { epoch: "epoch", ...patch }),
      reduce({ id: "update", when: "advanced" }, patch),
    ],
    rules: [reset(), step("ready"), step("advanced"), finish, failed("unclean"), failed("interrupted")],
  });
  const contract = spec({
    scope: recipe.name,
    limit: recipe.maxSteps + 1,
    proof: "closed",
    effects: {
      reset: { input: { subject: "string" }, outcomes: { ready: observation, unclean: {} } },
      step: {
        input: { subject: "string", ...observation },
        outcomes: { advanced: { observationVersion: "string" }, closed, interrupted: {} },
      },
    },
  });
  return project(recipe, source, { action: "reset", contract });
}

function episode(mode: "native" | "interactive", recipe: Recipe): Project {
  if (mode === "native") {
    return native(recipe);
  }
  return interactive(recipe);
}

function member(batch: Project["batch"], candidate: Slot): boolean {
  return batch.slots.some(({ id, subject }) => id === candidate.id && subject === candidate.subject);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate an independently supplied result; neither a successful stop nor a missing grade is a score. */
function validReceipt(slot: Slot, row: unknown): row is Receipt {
  if (!isRecord(row)) {
    return false;
  }
  return (
    row.id === slot.id &&
    row.subject === slot.subject &&
    present(row.evidence) &&
    present(row.observationVersion) &&
    (row.end === "terminated" || row.end === "truncated") &&
    row.cleaned === true &&
    Number.isFinite(row.reward)
  );
}

/** Strict view in manifest order. Reject duplicate, missing or foreign physical attempts. */
function results(batch: Project["batch"], receipts: readonly Receipt[]): Receipt[] {
  const byId = new Map(receipts.map((row) => [row.id, row]));
  if (byId.size !== receipts.length || receipts.length !== batch.slots.length) {
    throw new Error("Expected one receipt per trial");
  }
  return batch.slots.map((slot) => {
    const row = byId.get(slot.id);
    if (!validReceipt(slot, row)) {
      throw new Error(`Invalid receipt for trial: ${slot.id}`);
    }
    return row;
  });
}

export type { Project, Receipt, Recipe, Slot, Trial };
export { episode, interactive, member, native, reset, results, step, validReceipt, wrap };
