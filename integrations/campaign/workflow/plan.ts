import { type Controller, program, reduce, type RequestIntent, type StopIntent } from "@seatd/program";
import { compileProgram } from "@seatd/program/reactions";

// The host owns Git and the checked tree. Only requests and receipts cross this boundary.
export type Stage = "build" | "review" | "publish" | "check" | "land";
export type Fact = { node: Stage; output: Record<string, unknown> };

const checked = { commitSha: "string", baseSha: "string", treeSha: "string", checkId: "string" } as const;
const checkedReads = { commitSha: "commitSha", baseSha: "baseSha", treeSha: "treeSha", checkId: "checkId" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export function campaignPlan(mode: "branch" | "pr") {
  const pr = mode === "pr";
  const effects = {
    build: {
      input: { subject: "string" },
      outcomes: { "stage.build": { ...checked, builder: "string", card: "string" } },
    },
    review: {
      input: { ...checked, builder: "string", card: "string" },
      outcomes: { "stage.review": { approved: "boolean", reviewer: "string", treeSha: "string" } },
    },
    ...(pr && {
      publish: {
        input: { commitSha: "string", treeSha: "string", reviewer: "string" },
        outcomes: { "stage.publish": { pr: "string", branch: "string", headSha: "string" } },
      },
    }),
    check: {
      input: { ...checked },
      outcomes: { "stage.check": { ...checked, passed: "boolean" } },
    },
    land: {
      input: { ...checked },
      outcomes: { "stage.land": { ...checked, delivery: "string" } },
    },
  } as const;

  // The installer embeds these declarations as JSON and regenerates them on rollback.
  // Keep the caller's unqualified stage names and the serialized field order.
  const check: RequestIntent = { kind: "request", action: "check", reads: checkedReads };
  const failed: StopIntent = { kind: "stop", disposition: "failure" };
  const afterPublish: Controller[] = pr ? [{ id: "start-check", when: "stage.publish", intent: check }] : [];

  const source = program({
    name: "campaign-" + mode,
    initial: {
      subject: "", commitSha: "", baseSha: "", treeSha: "", checkId: "",
      builder: "", card: "", approved: false, reviewer: "",
      ...(pr && { pr: "", branch: "", headSha: "" }),
      passed: false, delivery: "",
    },
    reducers: [
      reduce({ id: "load-subject", when: "program.started" }, { subject: "subject" }),
      reduce({ id: "save-build", when: "stage.build" }, { ...checkedReads, builder: "builder", card: "card" }),
      reduce({ id: "save-review", when: "stage.review" }, { approved: "approved", reviewer: "reviewer", treeSha: "treeSha" }),
      ...(pr ? [reduce({ id: "save-publish", when: "stage.publish" }, { pr: "pr", branch: "branch", headSha: "headSha" })] : []),
      reduce({ id: "save-check", when: "stage.check" }, { ...checkedReads, passed: "passed" }),
      reduce({ id: "save-land", when: "stage.land" }, { ...checkedReads, delivery: "delivery" }),
    ],
    rules: [
      {
        id: "start-build",
        when: "program.started",
        intent: { kind: "request", action: "build", reads: { subject: "subject" } },
      },
      {
        id: "start-review",
        when: "stage.build",
        intent: { kind: "request", action: "review", reads: { ...checkedReads, builder: "builder", card: "card" } },
      },
      {
        id: "after-review",
        when: "stage.review",
        intent: {
          kind: "choose",
          field: "approved",
          yes: pr
            ? {
                kind: "request",
                action: "publish",
                reads: { commitSha: "commitSha", treeSha: "treeSha", reviewer: "reviewer" },
              }
            : check,
          no: failed,
        },
      },
      ...afterPublish,
      {
        id: "after-check",
        when: "stage.check",
        intent: {
          kind: "choose",
          field: "passed",
          yes: { kind: "request", action: "land", reads: checkedReads },
          no: failed,
        },
      },
      { id: "finish", when: "stage.land", intent: { kind: "stop", disposition: "success" } },
    ],
  });
  return compileProgram(source, {
    action: "build",
    timeoutMs: DAY_MS,
    contract: { scope: "campaign", limit: pr ? 5 : 4, proof: "stage.land", effects },
  });
}

export type CampaignPlan = ReturnType<typeof campaignPlan>;
