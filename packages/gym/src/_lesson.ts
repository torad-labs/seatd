import { type Endpoint, type SpecMonitor, spec } from "@seatd/program/program";
import { type EnvironmentConfig, type EnvironmentDescriptor, environment, type Trial } from "./gym.ts";

const TIMEOUT_MS = 10_000;
const CLEANUP_MS = 500;

function makeEndpoint(
  id: string,
  actions: readonly string[],
  confinement?: Endpoint["confinement"],
): Endpoint {
  return {
    ...(confinement !== undefined && { confinement }),
    template: { id, cwd: "/work", workspace: "isolated", argv: [id], adapter: id },
    catalog: { adapter: id, revision: "v1" },
    actions,
    cleanupMs: CLEANUP_MS,
  };
}

function makeSealedMonitor(): SpecMonitor {
  return spec("examiner", {
    observes: ["program.started", "closed", "unclean", "interrupted"],
    state: { isVerified: false },
    initial: "idle",
    successStates: ["verified"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "program.started": "awaiting" } },
      awaiting: {
        kind: "hot",
        on: {
          closed: { to: "verified", patch: { isVerified: { op: "lit", value: true } } },
          unclean: "failed",
          interrupted: "failed",
        },
      },
      verified: { kind: "cold" },
      failed: { kind: "cold" },
    },
  });
}

function makeFourRoleEnvironment(): EnvironmentDescriptor {
  return environment("school-env", {
    participant: {
      id: "student",
      kind: "pipe-agent",
      endpoint: makeEndpoint("student", ["prompt"]),
      reads: ["subject", "remaining"],
    },
    world: {
      id: "practice-world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: makeEndpoint("practice-world", ["reset", "step", "cleanup"], {
        provider: "isolate",
        profile: "sandbox-v1",
        hasBrokerFd: true,
      }),
      resetAction: "reset",
      cleanupAction: "cleanup",
    },
    services: [{ id: "trainer-svc", revision: "t1", capacity: 2, queue: 4, actions: ["learn", "seed"] }],
    examiner: {
      id: "examiner",
      sealedFields: ["heldOutRows", "examRubric"],
      sealedActions: ["certify"],
      monitor: makeSealedMonitor(),
      routes: [{ action: "seed", intercept: "learn" }],
    },
    budget: { maxActions: 16, timeoutMs: TIMEOUT_MS },
  });
}

const threeTrials: readonly Trial[] = [
  { id: "slot-0", caseId: "find-order", attempt: "1", seed: "s0", worldVersion: "w1", evidenceVersion: "e1" },
  { id: "slot-1", caseId: "edit-field", attempt: "1", seed: "s1", worldVersion: "w1", evidenceVersion: "e1" },
  {
    id: "slot-2",
    caseId: "reload-verify",
    attempt: "1",
    seed: "s2",
    worldVersion: "w1",
    evidenceVersion: "e1",
  },
];

function authoredEnvironmentError(name: string, config: EnvironmentConfig): string {
  const proc = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { environment } from "@seatd/gym";
       const { name, config } = await Bun.stdin.json();
       environment(name, config);`,
    ],
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(JSON.stringify({ name, config })),
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc.stderr.toString();
}

export {
  authoredEnvironmentError,
  makeEndpoint,
  makeFourRoleEnvironment,
  makeSealedMonitor,
  TIMEOUT_MS,
  threeTrials,
};
