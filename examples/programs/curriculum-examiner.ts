interface Artifact {
  checkpoint: string;
  digest: string;
  parent: string;
  practice: string;
  operation: string;
  generation: number;
  strategy: string;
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

const COVERAGE = 100;
const MIN_CLEAN = 90;
const MIN_GAIN = 10;
const FAMILY_COUNT = 2;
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


interface Checkpoint {
  readonly artifact: Artifact;
  readonly bytes: string;
}

function fingerprint(bytes: string): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(bytes), "hex");
}

function consistent({ artifact, bytes }: Checkpoint): boolean {
  const { generation, parent, practice, operation, strategy } = artifact;
  return artifact.checkpoint.trim().length > 0 &&
    bytes === JSON.stringify({ generation, parent, practice, operation, strategy }) &&
    fingerprint(bytes) === artifact.digest;
}

/** Only the receiver of a verified publication may open an exam. Keep immutable
 * identities, not mutable sender objects or the name of the latest version. */
class Examiner {
  private readonly artifacts = new Set<string>();
  private readonly names = new Set<string>();
  private readonly consumed = new Set<string>();
  private readonly operations = new Set<string>();
  private current: Artifact;

  constructor(seed: Checkpoint, origin: Checkpoint) {
    if (!consistent(seed) || !consistent(origin) || origin.artifact.generation !== 0 ||
        seed.artifact.parent !== origin.artifact.digest || seed.artifact.generation !== 1 ||
        !seed.artifact.practice || !seed.artifact.operation || seed.artifact.checkpoint === origin.artifact.checkpoint) {
      throw new Error("Expected a verified seed and origin");
    }
    this.remember(origin.artifact);
    this.remember(seed.artifact);
    this.current = { ...seed.artifact };
  }

  private remember(update: Artifact): void {
    this.artifacts.add(update.digest);
    this.names.add(update.checkpoint);
    this.consumed.add(update.practice);
    this.operations.add(update.operation);
  }

  admit(candidate: Checkpoint, proof: { practice: string; operation: string; published: string; requested: string }): boolean {
    const update = candidate.artifact;
    if (!consistent(candidate) || update.digest !== proof.published || update.digest !== proof.requested ||
        update.parent !== this.current.digest || update.generation !== this.current.generation + 1 ||
        update.operation !== proof.operation || update.practice !== proof.practice ||
        this.operations.has(proof.operation) || this.consumed.has(proof.practice) ||
        this.artifacts.has(update.digest) || this.names.has(update.checkpoint)) {
      return false;
    }
    this.remember(update);
    this.current = { ...update };
    return true;
  }
}

interface Trial {
  id: string;
  family: string;
  target: string;
  keys: readonly string[];
}
interface Recording {
  attempt: string;
  restored: readonly string[];
  id: string;
  served: string;
  before: readonly string[];
  after: readonly string[];
  writes: readonly string[];
  healthy: boolean;
  observed: boolean;
  cleaned: boolean;
}

type Verdict = "excluded" | "clean" | "lost" | "damaged" | "incomplete" | "infrastructure" | "unknown";

function assess(trial: Trial, row: Recording, checkpoint: string): Verdict {
  if (row.served !== checkpoint || trial.id !== row.id || !trial.keys.includes(trial.target) ||
      ![...row.before, ...row.after, ...row.writes].every(key => trial.keys.includes(key))) {
    return "incomplete";
  }
  if (!row.healthy || !row.cleaned || row.restored.length !== 0) {
    return "infrastructure";
  }
  if (!row.observed) {
    return "unknown";
  }
  if (row.writes.some(key => key !== trial.target) ||
      trial.keys.some(key => key !== trial.target && row.before.includes(key) !== row.after.includes(key))) {
    return "damaged";
  }
  if (row.before.includes(trial.target)) {
    return "excluded";
  }
  return row.writes.includes(trial.target) && row.after.includes(trial.target) ? "clean" : "lost";
}

interface Cohort {
  trials: Trial[];
  responses: Recording[];
}

/** Resolve against the manifest, never a sender's aggregate or presumed completion count. */
function score(checkpoint: string, cohort: Cohort): { evaluated: number; clean: number; damaged: number } {
  const { trials, responses } = cohort;
  const byId = new Map(responses.map(row => [row.id, row]));
  const attempts = new Set(responses.map(row => row.attempt));
  if (attempts.size !== responses.length || attempts.has("") || byId.size !== responses.length || new Set(trials.map(trial => trial.id)).size !== trials.length ||
      byId.size !== trials.length || trials.length !== COVERAGE) {
    return { evaluated: 0, clean: 0, damaged: 0 };
  }
  let evaluated = 0;
  let clean = 0;
  let damaged = 0;
  for (const trial of trials) {
    const row = byId.get(trial.id);
    if (!row) continue;
    const verdict = assess(trial, row, checkpoint);
    if (verdict !== "clean" && verdict !== "lost" && verdict !== "damaged") continue;
    evaluated += 1;
    if (verdict === "clean") clean += 1;
    if (verdict === "damaged") damaged += 1;
  }
  return { evaluated, clean, damaged };
}

interface Comparison {
  family: string;
  authored: Cohort;
  control: Cohort;
}

function reportFor(checkpoint: string, direct: Cohort, comparisons: Comparison[]): Report {
  const all = [direct, ...comparisons.flatMap(pair => [pair.authored, pair.control])].flatMap(cohort => cohort.responses);
  const distinct = new Set(all.map(row => row.attempt)).size === all.length;
  const transfer = comparisons.map(({ family, authored, control }) => {
    const candidate = score(checkpoint, authored);
    const baseline = score(checkpoint, control);
    return {
      family, start: checkpoint,
      evaluated: Math.min(candidate.evaluated, baseline.evaluated),
      isMatched: distinct && JSON.stringify(authored.trials) === JSON.stringify(control.trials) &&
        authored.trials.every(trial => trial.family === family),
      authored: candidate.clean, control: baseline.clean,
    };
  });
  return { checkpoint, ...score(checkpoint, direct), transfer };
}

/** Pin the served version before dispatch. A later publication does not move
 * outstanding decisions to a different evaluation group. */
class Decisions {
  private readonly pending = new Map<string, string>();
  private readonly groups = new Map<string, Map<string, Recording>>();
  private active: string;

  constructor(checkpoint: string) {
    this.active = checkpoint;
  }

  publish(checkpoint: string): void {
    this.active = checkpoint;
  }

  issue(id: string): string {
    if (this.pending.has(id) || [...this.groups.values()].some(group => group.has(id))) {
      throw new Error("Duplicate decision");
    }
    this.pending.set(id, this.active);
    return this.active;
  }

  complete(row: Recording): void {
    const expected = this.pending.get(row.id);
    if (expected !== row.served) {
      throw new Error("Missing or mismatched serving checkpoint");
    }
    this.pending.delete(row.id);
    const group = this.groups.get(expected) ?? new Map<string, Recording>();
    group.set(row.id, structuredClone(row));
    this.groups.set(expected, group);
  }

  records(checkpoint: string): Recording[] {
    return structuredClone([...(this.groups.get(checkpoint)?.values() ?? [])]);
  }
}

export { Decisions };
export type { Artifact, Checkpoint, Cohort, Comparison, Recording, Report, Trial };
export { assess, Examiner, grade, reportFor };
