import type { JsonObject } from "@seatd/protocol/json-value.types";
import { matches } from "../../run/choice.policy.ts";
import type { Menu, Selection } from "../../run/reactions.types.ts";
import { reactions } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const unavailable = "Policy decision unavailable";
interface Decision {
  run: string;
  revision: number;
  actor: string;
  answer: string;
}
function encode(actor: string, selection: Selection): Decision {
  const { run, decision, revision, checkpoint, option } = selection;
  return { run, revision, actor, answer: JSON.stringify({ run, decision, revision, checkpoint, option }) };
}
function offer(choice: Menu | undefined, isAvailable: boolean): Omit<Menu, "role"> {
  if (!(choice && isAvailable)) {
    throw new Error(unavailable);
  }
  const { role: _role, policyMode: _mode, learning: _learning, ...menu } = choice;
  return menu;
}

/** Acknowledgement is separate from dispatch. Only the current owner may collect an outbox. */
class Choices {
  private readonly journal: ReturnType<typeof reactions>;
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.journal = reactions(store);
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

  submit(payload: JsonObject, actor: string): { reply: unknown; resume?: string } {
    const { id, action, selection } = payload;
    if (typeof id !== "string" || !this.db.query("SELECT 1 FROM reaction_runs WHERE run=?").get(id)) {
      throw new Error(unavailable);
    }
    const { admission, entries } = this.journal.history(id);
    const { cut, revision } = this.journal.read(id);
    if (actor !== "host" && actor !== admission.objective.policy?.role) {
      throw new Error(unavailable);
    }
    if (action === "menu") {
      if (actor !== "host" && actor !== cut.choice?.role) {
        throw new Error(unavailable);
      }
      return { reply: offer(cut.choice, cut.phase !== "closed" && Date.now() < cut.deadline) };
    }
    const prior = entries.find(
      ({ seq, cut: step }) => step.choice?.revision === seq && matches(step.choice, selection),
    )?.cut.choice;
    if (!(prior && (actor === "host" || actor === prior.role) && matches(prior, selection))) {
      throw new Error("Invalid policy selection");
    }
    const answer = encode(actor, selection);
    const reply = { accepted: true, revision: selection.revision };
    if (this.accepted(answer)) {
      return { reply };
    }
    const at = Date.now();
    if (at >= cut.deadline || cut.phase === "closed" || cut.choice?.revision !== selection.revision) {
      throw new Error("Stale policy selection");
    }
    this.db
      .transaction(() => {
        if (cut.phase === "choosing") {
          const accepted = this.journal.commit(id, revision, {
            input: { kind: "select", selection, actor },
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
    if (cut.phase === "choosing" && (admission.plan.endpoint || admission.plan.caps?.length)) {
      return { reply, resume: id };
    }
    return { reply };
  }

  inspect(id: string): unknown[] {
    return this.db
      .query<Decision, [string]>("SELECT * FROM policy_answers WHERE run=? ORDER BY revision")
      .all(id)
      .map(({ actor, answer }) => ({ actor, selection: JSON.parse(answer) }));
  }
}

export { Choices };
