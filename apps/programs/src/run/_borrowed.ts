import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { type ClusterSpec, compileProgram, type ProgramPlan } from "@seatd/program/reactions";

const loaded = "Loaded";
const sampled = "Sampled";
const verified = "Verified";

function borrowed(timeoutMs: number): ProgramPlan {
  const caps = [
    cap.service("shared", {
      mode: "shared-service",
      revision: "stable",
      capacity: 2,
      queue: 1,
      actions: ["load", "sample", "verify"],
    }),
  ];
  const members = {
    caps: ["shared"],
    wires: [],
    drainOrder: ["shared"],
    budget: { maxActions: 1, timeoutMs },
  };
  const clusters: ClusterSpec[] = [
    { ...members, name: "first", ruleIds: ["sample"] },
    { ...members, name: "second", ruleIds: ["verify"] },
  ];
  return compileProgram(
    program({
      name: "study",
      initial: {},
      reducers: [],
      caps,
      clusters,
      rules: [
        on({ id: "root", when: "program.started" }, ({ request }) => request("shared.load", {})),
        on({ id: "sample", when: loaded }, ({ request }) => request("shared.sample", {})),
        on({ id: "verify", when: sampled }, ({ request }) => request("shared.verify", {})),
        on({ id: "done", when: verified }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      clusters,
      timeoutMs,
      action: "shared.load",
      contract: {
        scope: "study",
        limit: 3,
        proof: verified,
        effects: {
          "shared.load": { input: {}, outcomes: { [loaded]: {} } },
          "shared.sample": { input: {}, outcomes: { [sampled]: {} } },
          "shared.verify": { input: {}, outcomes: { [verified]: {} } },
        },
      },
    },
  );
}

export { borrowed, loaded, sampled, verified };
