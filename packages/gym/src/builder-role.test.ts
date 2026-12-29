import { expect, test } from "bun:test";
import { makeEndpoint, makeSealedMonitor, TIMEOUT_MS } from "./_lesson.ts";
import { environment } from "./gym.ts";

const MAX_ACTIONS = 8;

test("validates K3 builder role and sealed examiner endpoint boundaries", () => {
  const sealed = makeSealedMonitor();
  const world = {
    id: "practice",
    kind: "pipe-tool" as const,
    mode: "exclusive" as const,
    endpoint: makeEndpoint("practice", ["reset", "step"]),
  };
  const valid = environment("four-role-k3", {
    participant: { id: "student", kind: "policy" },
    world,
    builder: {
      id: "builder",
      kind: "pipe-tool",
      mode: "exclusive",
      dependsOn: ["practice"],
      endpoint: makeEndpoint("builder", ["build"], {
        provider: "isolate",
        profile: "gym-builder",
        hasBrokerFd: true,
        deniedPaths: ["/sealed"],
      }),
    },
    services: [],
    examiner: {
      id: "examiner",
      sealedFields: ["answerKey"],
      sealedActions: ["score"],
      monitor: sealed,
      endpoint: makeEndpoint("examiner", ["score"]),
    },
    budget: { maxActions: MAX_ACTIONS, timeoutMs: TIMEOUT_MS },
  });
  expect(valid.caps.map((capEntry) => capEntry.id)).toEqual(["builder", "examiner", "practice"]);
  expect(valid.cluster.drainOrder.indexOf("builder")).toBeLessThan(
    valid.cluster.drainOrder.indexOf("practice"),
  );
});

test("rejects unconfined builder and K3-confined examiner endpoints", () => {
  const sealed = makeSealedMonitor();
  const world = {
    id: "practice",
    kind: "pipe-tool" as const,
    mode: "exclusive" as const,
    endpoint: makeEndpoint("practice", ["reset", "step"]),
  };
  expect(() =>
    environment("unconfined-builder", {
      participant: { id: "student", kind: "policy" },
      world,
      builder: {
        id: "builder",
        kind: "pipe-tool",
        mode: "exclusive",
        endpoint: makeEndpoint("builder", ["build"]),
      },
      services: [],
      examiner: { id: "examiner", sealedFields: [], sealedActions: [], monitor: sealed },
      budget: { maxActions: MAX_ACTIONS, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow("requires isolate confinement");

  expect(() =>
    environment("confined-examiner", {
      participant: { id: "student", kind: "policy" },
      world,
      services: [],
      examiner: {
        id: "examiner",
        sealedFields: [],
        sealedActions: [],
        monitor: sealed,
        endpoint: makeEndpoint("examiner", ["score"], {
          provider: "isolate",
          profile: "wrong",
          hasBrokerFd: true,
        }),
      },
      budget: { maxActions: MAX_ACTIONS, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow("outside K3 isolate confinement");
});
