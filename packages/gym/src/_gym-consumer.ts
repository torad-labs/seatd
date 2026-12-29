import { expr } from "@seatd/program/expr";
import { program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { config } from "./_exercise.ts";
import { exercise } from "./gym.ts";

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

await Bun.write(Bun.stdout, JSON.stringify(gradeProgram()));
