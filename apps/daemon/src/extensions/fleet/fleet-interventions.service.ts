import type { FleetIntervention } from "@seatd/protocol/fleet-fields";
import type { TaskStore } from "./task-store.port.ts";

interface Counts {
  readonly questions: number;
  readonly approvals?: number;
}

interface Interventions {
  recent(): readonly FleetIntervention[];
  observe(entry: {
    readonly seat: string;
    readonly id: string;
    readonly at: number;
    readonly prior: Counts | undefined;
    readonly current: Counts | undefined;
    readonly isPriorManaged: boolean;
    readonly isCurrentManaged: boolean;
  }): void;
}

const LIMIT = 64;

// A count falling to zero cannot tell an answer from a withdrawal. An exit
// ends observation, not necessarily the underlying request.
function change(prior?: Counts, current?: Counts): FleetIntervention["kind"] | undefined {
  if (prior?.approvals === current?.approvals && prior?.questions === current?.questions) {
    return undefined;
  }
  const hadPrompt = prior !== undefined && (prior.questions > 0 || (prior.approvals ?? 0) > 0);
  if (current === undefined || current.approvals === undefined) {
    if (hadPrompt) {
      return "ended";
    }
    return undefined;
  }
  if (current.questions > 0 || current.approvals > 0) {
    if (hadPrompt) {
      return "changed";
    }
    return "observed";
  }
  if (hadPrompt) {
    return "closed";
  }
  return undefined;
}

export function createInterventions(store: () => TaskStore | undefined): Interventions {
  let rows: FleetIntervention[] | undefined;
  function recent(): FleetIntervention[] {
    rows ??= [...(store()?.interventions() ?? [])];
    return rows;
  }
  return {
    recent,
    observe(observation: Parameters<Interventions["observe"]>[0]): void {
      const { seat, id, at, current, prior } = observation;
      const kind = change(prior, current);
      if (kind === undefined) {
        return;
      }
      let counts = current;
      if (kind === "ended") {
        counts = prior;
      }
      const entry = {
        seat,
        id,
        at,
        kind,
        questions: counts?.questions ?? 0,
        approvals: counts?.approvals ?? 0,
      };
      const history = recent();
      // A result can close one turn's prompt and start another turn in the same
      // sample. A closure belongs to the old turn; open counts describe the new one.
      let { isCurrentManaged: isManaged } = observation;
      if (kind === "closed" || kind === "ended") {
        isManaged = observation.isPriorManaged;
      }
      history.push(entry);
      if (history.length > LIMIT) {
        history.shift();
      }
      if (isManaged) {
        store()?.recordIntervention(entry);
      }
    },
  };
}
