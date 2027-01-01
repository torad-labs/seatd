import { declaredPolicies } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { matches } from "../../run/choice.policy.ts";
import type { Cut, Menu, Selection } from "../../run/reactions.types.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const unavailable = "Policy decision unavailable";
interface Decision {
  run: string;
  revision: number;
  actor: string;
  answer: string;
}
function encode(actor: string, selection: Selection, servedCheckpoint?: string): Decision {
  const { run, decision, revision, checkpoint, option } = selection;
  return {
    run,
    revision,
    actor,
    answer: JSON.stringify({ run, decision, revision, checkpoint, option, servedCheckpoint }),
  };
}
function offer({ choice, phase, deadline }: Cut, actor: string): Omit<Menu, "role"> {
  const available = phase !== "closed" && Date.now() < deadline;
  if (!(choice && available) || (actor !== "host" && actor !== choice.role)) {
    throw new Error(unavailable);
  }
  const { role: _role, policyMode: _mode, isLearningAllowed: _learning, ...menu } = choice;
  return menu;
}

function servingCheckpoint(payload: JsonObject, prior: Menu, actor: string): string | undefined {
  // Only the authenticated policy provider may bind a serving identity.
  // A host override is a valid control input, never an inference receipt.
  const { servedCheckpoint } = payload;
  if (
    servedCheckpoint !== undefined &&
    (prior.policyMode !== "model" ||
      actor !== prior.role ||
      actor === "host" ||
      servedCheckpoint !== prior.checkpoint)
  ) {
    throw new Error("Serving checkpoint does not match the admitted provider and menu");
  }
  return servedCheckpoint;
}

function isManagedRun(admission: ReturnType<ReactionStore["admission"]>): boolean {
  return (
    admission.plan.endpoint !== undefined ||
    (admission.plan.caps?.length ?? 0) > 0 ||
    (admission.plan.objective.extension?.ports.length ?? 0) > 0
  );
}

/** Acknowledgement is separate from dispatch. Only the current owner may collect an outbox. */
class Choices {
  private readonly journal: ReactionStore;
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.journal = new ReactionStore(store);
    this.db.run(`CREATE TABLE IF NOT EXISTS policy_answers(
 run TEXT NOT NULL REFERENCES reaction_runs(run),revision INTEGER NOT NULL,
 actor TEXT NOT NULL, answer TEXT NOT NULL, PRIMARY KEY(run,revision))`);
  }

  private accepted(command: Decision): boolean {
    const { run, revision, actor, answer } = command;
    const prior = this.db
      .query<Decision, [string, number]>("SELECT * FROM policy_answers WHERE run=? AND revision=?")
      .get(run, revision);
    if (!prior) {
      return false;
    }
    if (prior.actor !== actor || prior.answer !== answer) {
      throw new Error("Conflicting policy answer");
    }
    return true;
  }

  private priorMenu(id: string, selection: JsonValue | undefined): Menu | null {
    if (!isJsonObjectValue(selection) || typeof selection.revision !== "number") {
      throw new Error("Invalid policy selection");
    }
    const row = this.db
      .query<{ menu: string }, [string, number]>(
        `SELECT entry->'$.cut.choice' AS menu FROM reaction_entries WHERE run=? AND seq=?
       AND entry->>'$.cut.choice.revision'=seq`,
      )
      .get(id, selection.revision);
    return row && JSON.parse(row.menu);
  }

  submit(payload: JsonObject, actor: string): { reply: unknown; resume?: string } {
    const { id, action, selection } = payload;
    if (typeof id !== "string" || !this.db.query("SELECT 1 FROM reaction_runs WHERE run=?").get(id)) {
      throw new Error(unavailable);
    }
    const admission = this.journal.admission(id);
    const { cut, revision } = this.journal.read(id);
    const policies = declaredPolicies(admission.objective);
    if (actor !== "host" && !policies.some((entry) => entry.role === actor)) {
      throw new Error(unavailable);
    }
    if (action === "menu") {
      return { reply: offer(cut, actor) };
    }
    const prior = this.priorMenu(id, selection);
    if (!(prior && (actor === "host" || actor === prior.role) && matches(prior, selection))) {
      throw new Error("Invalid policy selection");
    }
    const servedCheckpoint = servingCheckpoint(payload, prior, actor);
    const answer = encode(actor, selection, servedCheckpoint);
    const reply = { accepted: true, revision: selection.revision };
    if (this.accepted(answer)) {
      return { reply };
    }
    const at = Date.now();
    if (at >= cut.deadline || cut.phase === "closed" || cut.choice?.revision !== selection.revision) {
      throw new Error("Stale policy selection");
    }
    this.save(answer, selection, { cut, at, revision, servedCheckpoint });
    if (cut.phase === "choosing" && isManagedRun(admission)) {
      return { reply, resume: id };
    }
    return { reply };
  }

  private save(
    answer: Decision,
    selection: Selection,
    snapshot: { cut: Cut; at: number; revision: number; servedCheckpoint: string | undefined },
  ): void {
    const { run: id, actor } = answer;
    const { cut, at, revision, servedCheckpoint } = snapshot;
    this.db
      .transaction(() => {
        if (cut.phase === "choosing") {
          const accepted = this.journal.commit(id, revision, {
            input: {
              kind: "select",
              selection,
              actor,
              ...(servedCheckpoint !== undefined && { servedCheckpoint }),
            },
            at,
          });
          if (!accepted) {
            throw new Error("Policy choice lost its revision");
          }
        }
        this.db.run("INSERT INTO policy_answers VALUES(?,?,?,?)", [
          id,
          answer.revision,
          actor,
          answer.answer,
        ]);
      })
      .immediate();
  }

  recordShadow(
    payload: { readonly id: string; readonly selection: Selection; readonly servedCheckpoint?: string },
    actor: string,
  ): void {
    const { id, selection, servedCheckpoint } = payload;
    if (!this.db.query("SELECT 1 FROM reaction_runs WHERE run=?").get(id)) {
      throw new Error(unavailable);
    }
    const prior = this.priorMenu(id, { ...selection });
    if (
      !(
        prior &&
        prior.policyMode === "shadow" &&
        actor !== "host" &&
        actor === prior.role &&
        matches(prior, selection)
      )
    ) {
      throw new Error("Invalid shadow policy selection");
    }
    if (servedCheckpoint !== undefined && servedCheckpoint !== prior.checkpoint) {
      throw new Error("Serving checkpoint does not match the admitted provider and menu");
    }
    const answer = encode(actor, selection, servedCheckpoint);
    if (this.accepted(answer)) {
      return;
    }
    this.db
      .transaction(() => {
        if (!this.accepted(answer)) {
          this.db.run("INSERT INTO policy_answers VALUES(?,?,?,?)", [
            id,
            answer.revision,
            actor,
            answer.answer,
          ]);
        }
      })
      .immediate();
  }

  inspect(id: string): unknown[] {
    return this.db
      .query<Decision, [string]>("SELECT * FROM policy_answers WHERE run=? ORDER BY revision")
      .all(id)
      .map(({ actor, answer }) => ({ actor, selection: JSON.parse(answer) }));
  }
}

export { Choices };
