// seatd ProgramPlan v2. Each stage is an application effect owned by the host
// adapter. There are deliberately no session templates or escalation pools:
// the dispatcher's already supervised seats and Git are the only actuators.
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
  };

  const rawReducers: Record<string, { id: string; when: string; patch: Record<string, string> }> = {
    "program.started": { id: "load-subject", when: "program.started", patch: { subject: "subject" } },
    "stage.build": {
      id: "save-build",
      when: "stage.build",
      patch: { ...checkedReads, builder: "builder", card: "card" },
    },
    "stage.review": {
      id: "save-review",
      when: "stage.review",
      patch: { approved: "approved", reviewer: "reviewer", treeSha: "treeSha" },
    },
    ...(pr && {
      "stage.publish": {
        id: "save-publish",
        when: "stage.publish",
        patch: { pr: "pr", branch: "branch", headSha: "headSha" },
      },
    }),
    "stage.check": {
      id: "save-check",
      when: "stage.check",
      patch: { ...checkedReads, passed: "passed" },
    },
    "stage.land": {
      id: "save-land",
      when: "stage.land",
      patch: { ...checkedReads, delivery: "delivery" },
    },
  };

  const rawBank: Record<string, unknown> = {
    "program.started": {
      id: "start-build",
      when: "program.started",
      intent: { kind: "request", action: "build", reads: { subject: "subject" } },
    },
    "stage.build": {
      id: "start-review",
      when: "stage.build",
      intent: {
        kind: "request",
        action: "review",
        reads: { ...checkedReads, builder: "builder", card: "card" },
      },
    },
    "stage.review": {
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
          : { kind: "request", action: "check", reads: { ...checkedReads } },
        no: { kind: "stop", disposition: "failure" },
      },
    },
    ...(pr && {
      "stage.publish": {
        id: "start-check",
        when: "stage.publish",
        intent: { kind: "request", action: "check", reads: { ...checkedReads } },
      },
    }),
    "stage.check": {
      id: "after-check",
      when: "stage.check",
      intent: {
        kind: "choose",
        field: "passed",
        yes: { kind: "request", action: "land", reads: { ...checkedReads } },
        no: { kind: "stop", disposition: "failure" },
      },
    },
    "stage.land": {
      id: "finish",
      when: "stage.land",
      intent: { kind: "stop", disposition: "success" },
    },
  };

  const events = Object.keys(rawBank).toSorted();
  const subscriptions: Record<string, string> = {};
  const bank: Record<string, unknown> = {};
  const reducers: Record<string, unknown> = {};
  for (const event of events) {
    subscriptions[event] = "campaign";
    bank[event] = rawBank[event];
    reducers[event] = rawReducers[event];
  }

  const objective = {
    action: "build",
    timeoutMs: DAY_MS,
    contract: {
      scope: "campaign",
      limit: pr ? 5 : 4,
      proof: "stage.land",
      effects,
    },
  };

  return {
    version: 2 as const,
    name: "campaign-" + mode,
    initial: {
      subject: "",
      commitSha: "",
      baseSha: "",
      treeSha: "",
      checkId: "",
      builder: "",
      card: "",
      approved: false,
      reviewer: "",
      ...(pr && { pr: "", branch: "", headSha: "" }),
      passed: false,
      delivery: "",
    },
    subscriptions,
    bank,
    reducers,
    objective,
  };
}

export type CampaignPlan = ReturnType<typeof campaignPlan>;
