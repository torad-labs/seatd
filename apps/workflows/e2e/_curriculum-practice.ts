import { assess, type Recording, type Trial } from "../../../examples/programs/curriculum-examiner.ts";
import { play } from "./_curriculum-browser.ts";
import { type Course, digest, type Strategy } from "./_curriculum-evidence.ts";

const policies: readonly Strategy[] = ["label", "locator", "identity"];

interface Evidence {
  operation: string;
  trials: Trial[];
  recordings: Recording[];
}

/** Compare candidate selectors on the practiced cases, never on the sealed exam. */
async function demonstrate(
  home: string,
  operation: string,
  unit: Course["units"][number],
  subjects: readonly string[],
): Promise<Evidence> {
  const trials = subjects.map((id, index) => {
    const target = digest([operation, id]);
    const keys = [target, digest([operation, id, "other"])];
    if (unit.layout !== "ordered" && index % 2 === 1) {
      keys.reverse();
    }
    return { id, family: unit.layout, keys, target };
  });
  const requests = policies.flatMap((rule) =>
    trials.map((trial) => ({ trial, rule, served: rule, hasInjection: false })),
  );
  const recordings = await play(home, requests);
  const evidence = { operation, trials, recordings };
  await Bun.write(`${home}/practice-${digest(evidence)}.json`, JSON.stringify(evidence));
  return evidence;
}

function select(evidence: Evidence): Strategy {
  const { trials, recordings } = evidence;
  const expected = trials.length * policies.length;
  if (
    trials.length === 0 ||
    recordings.length !== expected ||
    new Set(recordings.map((row) => row.attempt)).size !== expected
  ) {
    throw new Error("Incomplete practice coverage");
  }
  const passing = policies.filter((rule) =>
    trials
      .map((trial) => {
        const rows = recordings.filter((recording) => recording.served === rule && recording.id === trial.id);
        const [row] = rows;
        if (!row || rows.length !== 1) {
          throw new Error("Missing or duplicate practice decision");
        }
        const verdict = assess(trial, row, rule);
        if (verdict !== "clean" && verdict !== "lost") {
          throw new Error("Ineligible browser evidence");
        }
        return verdict === "clean";
      })
      .every(Boolean),
  );
  const [best] = passing;
  if (!best) {
    throw new Error("No selector reproduced the verified practice changes");
  }
  return best;
}

async function practiced(home: string, proof: string, operation: string): Promise<Strategy> {
  const evidence: Evidence = await Bun.file(`${home}/practice-${proof}.json`).json();
  if (digest(evidence) !== proof || evidence.operation !== operation) {
    throw new Error("Practice bytes or operation changed");
  }
  return select(evidence);
}

export { demonstrate, practiced, select };
