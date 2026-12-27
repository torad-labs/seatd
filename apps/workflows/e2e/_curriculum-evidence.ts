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
  measures: readonly [number, number, number][];
}

function measurement({
  clean,
  left,
  right,
}: {
  clean: number;
  left: number;
  right: number;
}): [number, number, number] {
  return [clean, left, right];
}

const course: Course = {
  starters: ["locate-bin", "move-one-crate", "recount"],
  prefix: "revision-",
  units: [
    { name: "adjacent bins", size: 4 },
    { name: "rotated aisles", size: 6 },
    { name: "mixed inventory", size: 8 },
  ],
  measures: [
    measurement({ clean: 81, left: 5, right: 6 }),
    measurement({ clean: 92, left: 9, right: 8 }),
    measurement({ clean: 96, left: 12, right: 14 }),
  ],
};

interface Artifact {
  checkpoint: string;
  digest: string;
  parent: string;
  practice: string;
  operation: string;
  generation: number;
}

interface Arm {
  family: string;
  start: string;
  evaluated: number;
  isMatched: boolean;
  authored: number;
  control: number;
}

interface Report {
  checkpoint: string;
  evaluated: number;
  clean: number;
  damaged: number;
  transfer: readonly Arm[];
}

const CONTROL_A = 55;
const CONTROL_B = 61;
const COVERAGE = 100;
const MIN_CLEAN = 90;
const MIN_GAIN = 10;
const FAMILY_COUNT = 2;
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

function complete(report: Report, checkpoint: string): boolean {
  const count = (n: number): boolean => Number.isSafeInteger(n) && n >= 0 && n <= COVERAGE;
  const families = new Set(report.transfer.map((arm) => arm.family.trim()));
  return (
    report.checkpoint === checkpoint &&
    report.evaluated === COVERAGE &&
    count(report.clean) &&
    count(report.damaged) &&
    report.clean + report.damaged <= COVERAGE &&
    report.transfer.length === FAMILY_COUNT &&
    families.size === FAMILY_COUNT &&
    !families.has("") &&
    report.transfer.every(
      (arm) =>
        arm.start === checkpoint &&
        arm.isMatched &&
        arm.evaluated === COVERAGE &&
        count(arm.control) &&
        count(arm.authored),
    )
  );
}

function grade(report: Report, checkpoint: string): "passed" | "continue" | "incomplete" {
  if (!complete(report, checkpoint)) {
    return "incomplete";
  }
  const canPerform = report.clean >= MIN_CLEAN && report.damaged === 0;
  const canTeach = report.transfer.every((arm) => arm.authored - arm.control >= MIN_GAIN);
  if (canPerform && canTeach) {
    return "passed";
  }
  return "continue";
}

/** The verifier resolves stored bytes independently of trainer-provided display names. */
class Examiner {
  private readonly artifacts = new Set<string>();
  private readonly names = new Set<string>();
  private readonly consumed = new Set<string>();
  private current: Artifact;

  constructor(seed: Artifact, origin: Artifact) {
    this.current = seed;
    for (const artifact of [origin, seed]) {
      this.artifacts.add(artifact.digest);
      this.names.add(artifact.checkpoint);
      this.consumed.add(artifact.practice);
    }
  }

  admit(update: Artifact, proof: { practice: string; operation: string; bytes: string }): boolean {
    if (
      !(update.checkpoint.trim() && proof.practice && proof.operation) ||
      update.parent !== this.current.digest ||
      update.generation !== this.current.generation + 1 ||
      update.operation !== proof.operation ||
      update.practice !== proof.practice ||
      this.consumed.has(proof.practice) ||
      digest(proof.bytes) !== update.digest ||
      this.artifacts.has(update.digest) ||
      this.names.has(update.checkpoint)
    ) {
      return false;
    }
    this.artifacts.add(update.digest);
    this.names.add(update.checkpoint);
    this.consumed.add(proof.practice);
    this.current = update;
    return true;
  }
}

function probe(checkpoint: string, [clean, left, right]: readonly number[]): Report {
  if (clean === undefined || left === undefined || right === undefined) {
    throw new Error("Incomplete measurement");
  }
  const arm = (family: string, control: number, gain: number): Arm => ({
    family,
    start: checkpoint,
    evaluated: COVERAGE,
    isMatched: true,
    control,
    authored: control + gain,
  });
  return {
    checkpoint,
    evaluated: COVERAGE,
    clean,
    damaged: 0,
    transfer: [arm("A", CONTROL_A, left), arm("B", CONTROL_B, right)],
  };
}

export {
  type Artifact,
  type Course,
  course,
  digest,
  Examiner,
  grade,
  manifest,
  measurement,
  probe,
  type Report,
  VALID_LOSS,
};
