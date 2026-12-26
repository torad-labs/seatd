import { expr } from "@seatd/workflow/expr";
import { type Expr, type SpecMonitor, spec } from "@seatd/workflow/program";
import type { SchemaRegistry } from "@seatd/workflow/schema-v2";
import {
  capture,
  type EnvironmentDescriptor,
  environment,
  labels,
  type ViewSpec,
  view,
} from "../../../packages/gym/src/gym.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import { GYM_K3_PEER } from "./_multi-role-gym-k3-peers.ts";

const PASS_CLEAN = 90;
const MIN_GAIN = 10;
const CAMPAIGN_LIMIT = 32;
const CLEANUP_MS = 5000;
const TIMEOUT_MS = 45_000;
const TRAINER_CAPACITY = 2;
const TRAINER_QUEUE = 2;
const W2_CLEAN = 79;
const W3_CLEAN = 93;
const W4_CLEAN = 94;

interface GymK3Paths {
  readonly root: string;
  readonly home: string;
  readonly practiceWorkspace: string;
  readonly builderWorkspace: string;
  readonly builderScript: string;
  readonly probeTargetsJson: string;
  readonly sealedExaminerDir: string;
  readonly answerKeyPath: string;
  readonly studentLedger: string;
  readonly practiceLedger: string;
  readonly trainerLedger: string;
  readonly examinerLedger: string;
}

const TRANSFER_SCHEMAS: SchemaRegistry = {
  transferArm: {
    kind: "object",
    properties: { student: "number", reference: "number" },
    required: ["student", "reference"],
  },
};

function examPassGuard(): Expr {
  return expr.and(
    expr.gte(expr.event("clean"), expr.lit(PASS_CLEAN)),
    expr.eq(expr.event("damaged"), expr.lit(0)),
    expr.every(expr.event("transfer"), {
      binding: "arm",
      predicate: expr.gte(
        expr.sub(expr.get(expr.var("arm"), "student"), expr.get(expr.var("arm"), "reference")),
        expr.lit(MIN_GAIN),
      ),
    }),
  );
}

function buildSealedMonitor(): SpecMonitor {
  return spec("examiner", {
    observes: ["practice.completed", "exam.reported"],
    state: { rounds: 0, lastClean: 0 },
    initial: "idle",
    successStates: ["passed"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "practice.completed": "examining" } },
      examining: {
        kind: "hot",
        on: {
          "exam.reported": [
            {
              to: "passed",
              guard: examPassGuard(),
              patch: { rounds: expr.add(expr.state("rounds"), expr.lit(1)), lastClean: expr.event("clean") },
            },
            {
              to: "continue",
              patch: { rounds: expr.add(expr.state("rounds"), expr.lit(1)), lastClean: expr.event("clean") },
            },
          ],
        },
      },
      continue: { kind: "cold", on: { "practice.completed": "examining" } },
      passed: { kind: "cold" },
    },
  });
}

function execAdapter(mode: string): string {
  return JSON.stringify({ kind: "executable", argv: [process.execPath, GYM_K3_PEER, mode] });
}

function participantRole(paths: GymK3Paths): Parameters<typeof environment>[1]["participant"] {
  return {
    id: "student",
    kind: "pipe-agent",
    reads: ["checkpoint", "remaining"],
    endpoint: {
      template: {
        id: "student",
        cwd: paths.home,
        workspace: "shared",
        argv: [process.execPath, GYM_K3_PEER, "student-proc", paths.studentLedger],
        adapter: execAdapter("student-adapter"),
      },
      catalog: { adapter: "agent-turn:gym-student", revision: "1" },
      actions: ["prompt"],
      cleanupMs: CLEANUP_MS,
    },
    policy: {
      rule: "choose-curriculum",
      role: "student",
      checkpoint: "w1",
      visible: ["checkpoint", "remaining"],
      limit: 1,
      mode: "model",
    },
  };
}

function worldAndBuilderRoles(
  paths: GymK3Paths,
): Pick<Parameters<typeof environment>[1], "world" | "builder"> {
  return {
    world: {
      id: "practice",
      kind: "pipe-tool",
      mode: "exclusive",
      resetAction: "reset",
      endpoint: {
        template: {
          id: "practice",
          cwd: paths.practiceWorkspace,
          workspace: "shared",
          argv: [process.execPath, GYM_K3_PEER, "practice-proc", paths.practiceLedger],
          adapter: execAdapter("practice-adapter"),
        },
        catalog: { adapter: "gym-practice", revision: "1" },
        actions: ["warmup", "run", "reset"],
        cleanupMs: CLEANUP_MS,
      },
    },
    builder: {
      id: "builder",
      kind: "pipe-tool",
      mode: "exclusive",
      dependsOn: ["practice"],
      endpoint: {
        template: {
          id: "builder",
          cwd: paths.builderWorkspace,
          workspace: "isolated",
          argv: [process.execPath, paths.builderScript, paths.probeTargetsJson],
          adapter: "isolate",
        },
        catalog: { adapter: "isolate", revision: "1" },
        actions: ["build"],
        cleanupMs: CLEANUP_MS,
        confinement: {
          provider: "isolate",
          profile: "gym-builder",
          hasBrokerFd: true,
          deniedPaths: [paths.sealedExaminerDir],
        },
      },
    },
  };
}

function examinerRole(paths: GymK3Paths): Parameters<typeof environment>[1]["examiner"] {
  return {
    id: "examiner",
    sealedFields: ["answerKey", "heldOutRows"],
    sealedActions: ["examiner.score"],
    monitor: buildSealedMonitor(),
    endpoint: {
      template: {
        id: "examiner",
        cwd: paths.home,
        workspace: "shared",
        argv: [process.execPath, GYM_K3_PEER, "examiner-proc", paths.examinerLedger, paths.answerKeyPath],
        adapter: execAdapter("examiner-adapter"),
      },
      catalog: { adapter: "gym-examiner", revision: "1" },
      actions: ["score"],
      cleanupMs: CLEANUP_MS,
    },
  };
}

function buildGymK3Environment(paths: GymK3Paths): EnvironmentDescriptor {
  return environment("browser-school-k3", {
    participant: participantRole(paths),
    ...worldAndBuilderRoles(paths),
    services: [
      {
        id: "trainer",
        revision: "trainer-v1",
        capacity: TRAINER_CAPACITY,
        queue: TRAINER_QUEUE,
        actions: ["seed", "learn"],
        dependsOn: ["practice"],
        endpoint: {
          template: {
            id: "trainer",
            cwd: paths.home,
            workspace: "shared",
            argv: [process.execPath, GYM_K3_PEER, "trainer-proc", paths.trainerLedger],
            adapter: execAdapter("trainer-adapter"),
          },
          catalog: { adapter: "gym-trainer", revision: "1" },
          actions: ["seed", "learn"],
          cleanupMs: CLEANUP_MS,
        },
      },
    ],
    examiner: examinerRole(paths),
    budget: { maxActions: CAMPAIGN_LIMIT, timeoutMs: TIMEOUT_MS },
  });
}

function buildGymK3View(): { readonly viewSpec: ViewSpec; readonly tapProfile: TapProfile } {
  const viewCapture = capture(["decisions", "receipts"], { retention: 128 });
  const viewRules = labels([
    {
      id: "warmup-verdict",
      action: "practice.warmup",
      source: "receipt",
      field: "receipt.fields.verdict",
      values: [
        { when: "clean", label: "clean", value: 1 },
        { when: "wrong", label: "wrong", value: 0 },
      ],
      units: "episodes",
    },
    {
      id: "curriculum-credit",
      action: "practice.run",
      source: "annotation",
      kind: "audit",
      field: "annotation.fields.ok",
      values: [
        { when: true, label: "verified", value: 1 },
        { when: false, label: "retracted", value: 0 },
      ],
      units: "credits",
      decision: { kind: "choice", role: "student", checkpoint: "w1" },
    },
  ]);
  const viewSpec = view("school-credit-view", {
    purpose: "training",
    subscriber: "gym-views",
    fields: [
      "input.kind",
      "action",
      "operation",
      "receipt.version",
      "receipt.application",
      "receipt.fields.verdict",
      "annotation.fields.ok",
      "annotation.fields.id",
      "annotation.fields.actor",
      "annotation.fields.role",
      "annotation.fields.checkpoint",
    ],
    rules: viewRules,
    capture: viewCapture,
  });
  return {
    viewSpec,
    tapProfile: {
      id: viewSpec.subscriber,
      revision: 1,
      reader: "analyst",
      retention: viewSpec.retention,
      fields: [...viewSpec.fields],
    },
  };
}

export type { GymK3Paths };
export {
  buildGymK3Environment,
  buildGymK3View,
  CAMPAIGN_LIMIT,
  examPassGuard,
  TIMEOUT_MS,
  TRANSFER_SCHEMAS,
  W2_CLEAN,
  W3_CLEAN,
  W4_CLEAN,
};
