import { expect, test } from "bun:test";
import { on, program, spec } from "@seatd/program";
import { compileProgram } from "@seatd/program/reactions";
import { makeEnvRecord, makeScratchFolder, removeScratchFolder } from "./_review-scratch.ts";
import {
  capture,
  environment,
  lesson,
  lessonAttachment,
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
  trainingReview,
  trials,
} from "./gym.ts";
import {
  buildReviewAuditPrompt,
  buildReviewFindingJsonSchema,
  detectRentalHost,
  REVIEW_FINDING_JSON_SCHEMA,
  validateReviewFinding,
} from "./review.ts";
import {
  buildClaudeReviewArgv,
  buildConfinedReviewCommand,
  buildDarwinSeatbeltProfile,
  isPathEqualOrWithin,
} from "./review-sandbox.policy.ts";
import { runReviewWorkerCli } from "./review-worker.adapter.ts";

const WORKER_SCRIPT = `${import.meta.dir}/review-worker.adapter.ts`;
const MAX_TURNS = 4;
const REVIEW_TIMEOUT_MS = 15_000;
const RULE_BUDGET = 4;
const WORLD_CLEANUP_MS = 1000;
const LESSON_TIMEOUT_MS = 10_000;
const LESSON_BUDGET = 8;
const LESSON_STEPS = 2;
const RETENTION_SIZE = 64;

function buildCompiledReviewProgram(folder: string): ReturnType<typeof compileProgram> {
  const reviewer = trainingReview("reviewer", {
    cwd: folder,
    readOnlyFrom: folder,
    extraInstructions: "Classify whether failures come from harness breakage or student mistakes.",
    verdictOptions: ["broken", "student-mistake", "cannot-tell"],
    model: "claude-opus-4-6",
    allowedHosts: ["torad-server"],
  });
  const wired = reviewer.rules({
    when: "program.started",
    defaults: { triesPath: `${folder}/tries.jsonl`, mlflowUri: `sqlite:///${folder}/mlflow.db` },
  });
  return compileProgram(
    program({
      name: "campaign-with-review",
      caps: [reviewer.capability],
      initial: { ...wired.initial },
      reducers: [...wired.reducers],
      rules: [
        ...wired.rules,
        on({ id: "done", when: wired.settledPort.name }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps: [reviewer.capability.declaration],
      action: "reviewer.audit",
      timeoutMs: REVIEW_TIMEOUT_MS,
      contract: spec({
        scope: "review-flow",
        limit: RULE_BUDGET,
        proof: wired.settledPort.name,
        emits: { [wired.settledPort.name]: REVIEW_SETTLED_SHAPE },
        effects: {
          "reviewer.audit": {
            cap: "reviewer",
            input: REVIEW_AUDIT_INPUT_SHAPE,
            outcomes: {
              [reviewer.completedEvent]: REVIEW_COMPLETED_SHAPE,
              [reviewer.skippedEvent]: REVIEW_SKIPPED_SHAPE,
            },
          },
        },
      }),
    },
  );
}

function buildSampleLessonAttachment(folder: string): ReturnType<typeof lessonAttachment> {
  const examiner = spec("examiner", {
    isSealed: true,
    observes: ["program.started", "closed", "unclean", "interrupted"],
    state: { isDone: false },
    initial: "idle",
    successStates: ["done"],
    states: {
      idle: { kind: "cold", on: { "program.started": "running" } },
      running: {
        kind: "hot",
        on: {
          closed: { to: "done", patch: { isDone: { op: "lit", value: true } } },
          unclean: "failed",
          interrupted: "failed",
        },
      },
      done: { kind: "cold" },
      failed: { kind: "cold" },
    },
  });
  const env = environment("browser-env", {
    participant: { id: "student", kind: "policy", reads: ["subject"] },
    world: {
      id: "world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: {
        template: {
          id: "world",
          cwd: folder,
          workspace: "isolated",
          argv: ["world"],
          adapter: "jsonl",
          io: "jsonl",
        },
        catalog: { adapter: "seatd:jsonl", revision: "1" },
        actions: ["reset", "step"],
        cleanupMs: WORLD_CLEANUP_MS,
      },
      resetAction: "reset",
    },
    services: [],
    examiner: { id: "examiner", sealedFields: [], sealedActions: [], monitor: examiner },
    budget: { maxActions: LESSON_BUDGET, timeoutMs: LESSON_TIMEOUT_MS },
  });
  const lessonPlan = lesson("eval-round", {
    mode: "evaluate",
    environment: env,
    trials: trials("t1", {
      trials: [{ id: "s1", caseId: "c1", attempt: "1", seed: "1", worldVersion: "1", evidenceVersion: "1" }],
      concurrency: 1,
      maxSteps: LESSON_STEPS,
      timeoutMs: LESSON_TIMEOUT_MS,
    }),
    capture: capture(["receipts"], { retention: RETENTION_SIZE }),
  });
  return lessonAttachment(lessonPlan);
}

test("review schemas and restricted sandbox argv omit Bash and bypassPermissions", () => {
  const folder = makeScratchFolder("seatd-review-policies");
  try {
    expect(typeof runReviewWorkerCli).toBe("function");
    expect(REVIEW_FINDING_JSON_SCHEMA.required).toContain("strongestOtherCause");
    expect(buildReviewFindingJsonSchema(["broken", "student-mistake"]).required).toContain("verdict");
    expect(isPathEqualOrWithin(`${folder}/confirm/a.jsonl`, `${folder}/confirm`)).toBe(true);
    const seatbelt = buildDarwinSeatbeltProfile(
      [{ requestedPath: "/tmp/c", realPath: "/tmp/c", kind: "file" }],
      "/tmp/seatd-review-scratch-abc",
    );
    expect(seatbelt).toContain("(deny file-write*)");
    expect(seatbelt).not.toContain('(subpath "/tmp")');
    const args = buildClaudeReviewArgv({
      launcherArgv: ["claude-splice"],
      promptText: "p",
      addDirs: [folder],
      verdictOptions: ["broken", "student-mistake", "cannot-tell"],
      maxTurns: MAX_TURNS,
    });
    expect(args).toContain("--restricted");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("Read,Grep,Glob");
    expect(args).not.toContain("bypassPermissions");
    expect(
      buildConfinedReviewCommand({
        backend: "linux-bwrap",
        sandboxExecutable: "/usr/bin/bwrap",
        claudeArgv: args,
        cwd: folder,
        homeDir: folder,
        existingClaudeScratchDirs: [],
        sealedTargets: [
          { requestedPath: `${folder}/confirm`, realPath: `${folder}/confirm`, kind: "directory" },
        ],
        env: makeEnvRecord([["HOME", folder]]),
      }),
    ).toContain("--ro-bind");
  } finally {
    removeScratchFolder(folder);
  }
});

test("review prompts, extraInstructions, verdictOptions, and LessonPlan attachments compile cleanly", () => {
  const folder = makeScratchFolder("seatd-review-prompt");
  try {
    const prompt = buildReviewAuditPrompt(
      {
        triggerEvent: "batch.graded",
        triesPath: `${folder}/tries.jsonl`,
        logsPath: "",
        dataPath: "",
        mlflowUri: "",
        historyPath: "",
        contextSummary: "s",
      },
      { extraInstructions: "Focus on selector drift", verdictOptions: ["broken", "cannot-tell"] },
    );
    expect(prompt).toContain("Focus on selector drift");
    expect(prompt).toContain('"broken", "cannot-tell"');
    expect(
      validateReviewFinding(
        {
          evidence: "counts",
          cause: "c",
          strongestOtherCause: "o",
          proposedChange: "no_change",
          predictedResult: "p",
          verdict: "guessed",
        },
        { verdictOptions: ["broken", "student-mistake", "cannot-tell"] },
      ),
    ).toMatchObject({ isOk: false, reason: "invalid-finding" });
    expect(detectRentalHost(makeEnvRecord([["RIG_RENTAL", "1"]]))).toMatchObject({ isAllowed: false });
    expect(buildCompiledReviewProgram(folder).subscriptions.ReviewSkipped).toBe("review-flow");
    expect(JSON.parse(buildSampleLessonAttachment(folder).batch).slots).toHaveLength(1);
  } finally {
    removeScratchFolder(folder);
  }
});

test("review-worker CLI refuses rental hosts with ReviewSkipped", async () => {
  const folder = makeScratchFolder("seatd-review-cli");
  try {
    const cliChild = Bun.spawn(
      [process.execPath, WORKER_SCRIPT, "--cwd", folder, "--read-only-from", folder],
      {
        cwd: folder,
        env: makeEnvRecord([
          ["HOME", folder],
          ["PATH", Bun.env.PATH],
          ["CLOUDRIFT_INSTANCE_ID", "cr-7"],
        ]),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await cliChild.exited).toBe(0);
    expect(JSON.parse(await new Response(cliChild.stdout).text())).toMatchObject({
      outcome: "ReviewSkipped",
      fields: { reason: "rental-host-refused" },
    });
  } finally {
    removeScratchFolder(folder);
  }
});

test("review-worker CLI names a turn or time limit that is not a number above zero", () => {
  const folder = makeScratchFolder("seatd-review-limits");
  try {
    for (const [option, limit] of [
      ["--timeout-ms", "10m"],
      ["--timeout-ms", ""],
      ["--max-turns", "0"],
      ["--max-turns", "-5"],
    ] as const) {
      const child = Bun.spawnSync(
        [process.execPath, WORKER_SCRIPT, "--cwd", folder, "--read-only-from", folder, option, limit],
        { env: makeEnvRecord([["PATH", Bun.env.PATH]]), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );
      expect(child.exitCode).not.toBe(0);
      expect(child.stderr.toString()).toContain(
        `Expected a number above zero after ${option}, not '${limit}'`,
      );
    }
  } finally {
    removeScratchFolder(folder);
  }
});
