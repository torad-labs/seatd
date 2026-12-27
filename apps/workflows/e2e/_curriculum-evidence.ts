import { type TrialsPlan, trials } from "../../../packages/gym/src/gym.ts";

interface Course {
  starters: readonly string[];
  interact?(step: {
    unit: string;
    subjects: readonly string[];
    operation: string;
    starter?: number;
  }): Promise<readonly boolean[]>;
  prefix: string;
  units: readonly { name: string; size: number; recipe?: unknown }[];
  strategies: readonly Strategy[];
}

type Strategy = "label" | "locator" | "identity";

const course: Course = {
  starters: ["locate-bin", "move-one-crate", "recount"],
  prefix: "revision-",
  units: [
    { name: "adjacent bins", size: 4 },
    { name: "rotated aisles", size: 6 },
    { name: "mixed inventory", size: 8 },
  ],
  strategies: ["label", "locator", "identity"],
};

const VALID_LOSS = 1;
const BATCH_MS = 20_000;

function digest(evidence: unknown): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(evidence), "hex");
}

function manifest(name: string, tasks: readonly string[]): TrialsPlan["batch"]["slots"] {
  return trials(name, {
    trials: tasks.map((caseId, index) => ({
      id: `${name}-${index}`,
      caseId,
      attempt: "first",
      seed: String(index),
      worldVersion: "1",
      evidenceVersion: "1",
    })),
    concurrency: 1,
    maxSteps: 3,
    timeoutMs: BATCH_MS,
  }).batch.slots;
}

export { type Course, course, digest, manifest, type Strategy, VALID_LOSS };
export type { Artifact, Report } from "../../../examples/programs/curriculum-examiner.ts";
export { Examiner, grade } from "../../../examples/programs/curriculum-examiner.ts";
