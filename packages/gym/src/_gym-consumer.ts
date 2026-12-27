import { expr } from "@seatd/program/expr";
import { program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { config } from "./_exercise.ts";
import { type EpisodeConfig, type ExerciseConfig, episode, exercise, trialCounts } from "./gym.ts";

interface ExerciseRequest {
  readonly exerciseName: string;
  readonly participant: ExerciseConfig["participant"];
}

type Request =
  | ExerciseRequest
  | { readonly batchGrade: true }
  | { readonly limits: EpisodeConfig["limits"] }
  | { readonly counts: Parameters<typeof trialCounts> };

function gradeProgram(): ProgramPlan {
  // The host deliberately returns an unrelated positive claim. The batch must
  // use the independent examiner's signed-off observation instead.
  const trial = exercise("sample", { ...config, limits: { turns: 1, duration: "5s" } });
  const source = program({
    ...trial,
    name: "campaign",
    rules: [
      {
        id: "begin",
        when: "program.started",
        emits: [trial.open.name],
        ports: { [trial.open.name]: trial.open.schema },
        intent: { kind: "emit", port: trial.open.name, payload: { subject: expr.event("subject") } },
      },
      ...trial.rules,
      {
        id: "complete",
        when: trial.graded.name,
        intent: { kind: "stop", disposition: "success", label: "graded", evidence: expr.lit({ reward: 1 }) },
      },
      { id: "failed", when: trial.incomplete.name, intent: { kind: "stop", disposition: "failure" } },
    ],
  });
  return compileProgram(source);
}

function consume(request: Request): unknown {
  if ("exerciseName" in request) {
    return exercise(request.exerciseName, { ...config, participant: request.participant });
  }
  if ("batchGrade" in request) {
    return gradeProgram();
  }
  if ("counts" in request) {
    return trialCounts(...request.counts);
  }
  return episode("session", { ...config, limits: request.limits });
}

if (process.argv[1] === import.meta.path) {
  const request: Request = await Bun.stdin.json();
  await Bun.write(Bun.stdout, JSON.stringify(consume(request)));
}

function gymConsumer(request: ExerciseRequest): ReturnType<typeof exercise>;
function gymConsumer(request: Request): unknown;
function gymConsumer(request: Request): unknown {
  const child = Bun.spawnSync([process.execPath, import.meta.path], {
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  return JSON.parse(child.stdout.toString());
}

export { gymConsumer };
