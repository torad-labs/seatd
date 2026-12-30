const BOUNDARY_PREAMBLE = `
import { on, reduce } from "@seatd/program/program";
import { makeEndpoint, makeFourRoleEnvironment, TIMEOUT_MS, threeTrials } from "./_lesson.ts";
import { lesson, trials } from "./gym.ts";
const baseEnv = makeFourRoleEnvironment();
const examinerEndpoint = makeEndpoint("examiner", ["certify", "grade"]);
const gradedEnv = {
  ...baseEnv,
  examiner: { ...baseEnv.examiner, endpoint: examinerEndpoint },
  caps: [
    ...baseEnv.caps,
    { id: "examiner", kind: "pipe-tool", mode: "exclusive", endpoint: examinerEndpoint },
  ],
};
const work = trials("hook-bounds", {
  trials: threeTrials.slice(0, 1),
  concurrency: 1,
  maxSteps: 2,
  timeoutMs: TIMEOUT_MS,
});
`;

const TAMPER_CLOSED_SCRIPT: string = `${BOUNDARY_PREAMBLE}
lesson("override-closed", {
  mode: "interactive",
  environment: baseEnv,
  trials: work,
  participantRules: [on({ id: "stealClose", when: "closed" }, ({ stop }) => stop("success"))],
});
`;

const TAMPER_FENCE_REDUCER_SCRIPT: string = `${BOUNDARY_PREAMBLE}
lesson("tamper-fence-reducer", {
  mode: "interactive",
  environment: baseEnv,
  trials: work,
  participantReducers: [
    reduce(
      { id: "force-valid", when: "ready" },
      {},
      { compute: { validObservation: { op: "lit", value: true } } },
    ),
  ],
});
`;

const TAMPER_SEALED_REDUCER_SCRIPT: string = `${BOUNDARY_PREAMBLE}
lesson("read-sealed-reducer", {
  mode: "interactive",
  environment: baseEnv,
  trials: work,
  initial: { leaked: "" },
  participantReducers: [reduce({ id: "leak-sealed", when: "ready" }, { leaked: "heldOutRows" })],
});
`;

const TAMPER_GRADE_ACTION_SCRIPT: string = `${BOUNDARY_PREAMBLE}
lesson("direct-grade-call", {
  mode: "interactive",
  environment: gradedEnv,
  trials: work,
  grading: { action: "grade", input: { subject: "string" }, passOutcome: "gradedOk" },
  participantRules: [
    on({ id: "callGrade", when: "ready" }, ({ request }) =>
      request("examiner.grade", { subject: "subject" }),
    ),
  ],
});
`;

const FENCED_CUSTOM_READY_SCRIPT: string = `${BOUNDARY_PREAMBLE}
const customReady = lesson("fenced-custom-ready", {
  mode: "interactive",
  environment: baseEnv,
  trials: work,
  participantRules: [
    on({ id: "customReady", when: "ready" }, ({ request }) =>
      request("step", { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" }),
    ),
  ],
});
await Bun.write(Bun.stdout, JSON.stringify(customReady));
`;

export {
  FENCED_CUSTOM_READY_SCRIPT,
  TAMPER_CLOSED_SCRIPT,
  TAMPER_FENCE_REDUCER_SCRIPT,
  TAMPER_GRADE_ACTION_SCRIPT,
  TAMPER_SEALED_REDUCER_SCRIPT,
};
