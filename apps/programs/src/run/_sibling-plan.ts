import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { type ClusterSpec, compileProgram, type ProgramPlan } from "@seatd/program/reactions";

const retryOutcome = "Retry";
const measuredOutcome = "Measured";

function siblingPlan(innerMs: number, outerMs: number, timeoutMs: number): ProgramPlan {
  const caps = [
    cap.service("meter", {
      mode: "shared-service",
      actions: ["sample", "release"],
      capacity: 1,
      queue: 1,
      revision: "r1",
    }),
  ];
  const members = { caps: ["meter"], wires: [], drainOrder: ["meter"] };
  const clusters: ClusterSpec[] = [
    { ...members, name: "left", ruleIds: ["begin"], budget: { maxActions: 1, timeoutMs: innerMs } },
    { ...members, name: "right", ruleIds: ["again"], budget: { maxActions: 1, timeoutMs: outerMs } },
  ];
  return compileProgram(
    program({
      name: "siblings",
      initial: {},
      reducers: [],
      clusters,
      caps,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("meter.sample", {})),
        on({ id: "again", when: retryOutcome }, ({ request }) => request("meter.sample", {})),
        on({ id: "done", when: measuredOutcome }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "meter.sample",
      caps,
      clusters,
      timeoutMs,
      duties: [{ id: "cleanup", action: "meter.release", after: [] }],
      contract: {
        scope: "trial",
        limit: 2,
        proof: measuredOutcome,
        effects: { "meter.sample": { input: {}, outcomes: { [retryOutcome]: {}, [measuredOutcome]: {} } } },
      },
    },
  );
}

export { siblingPlan };
