interface PeerRequest {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

interface TransferArm {
  readonly start: string;
  readonly tasks: string;
  readonly sampling: string;
  readonly conditions: string;
  readonly diagnostic: string;
  readonly interactions: number;
  readonly updates: number;
  readonly expected: number;
  readonly evaluated: number;
  readonly cost: number;
  readonly recipe: string;
  readonly learner: string;
  readonly before: number;
  readonly after: number;
}

interface TransferPair {
  readonly seed: string;
  readonly authored: TransferArm;
  readonly control: TransferArm;
}

const ARCHITECT_ROLE = "architect";
const ARCHITECT_CHECKPOINT = "arch-v2";
const INTERACTIONS = 30;
const EXPECTED_ITEMS = 20;
const AUTHORED_BEFORE = 8;
const AUTHORED_AFTER = 13;
const CONTROL_BEFORE = 10;
const CONTROL_AFTER = 12;
const UNCERTAINTY = 0.5;
const EXPECTED_TRANSFER_GAIN = 15;

function buildTransferPair(recipe: string, seed: string): TransferPair {
  const sharedArm = {
    start: ARCHITECT_CHECKPOINT,
    tasks: "route-set",
    sampling: "balanced",
    conditions: "empty-cache",
    diagnostic: "route-probe",
    interactions: INTERACTIONS,
    updates: 2,
    expected: EXPECTED_ITEMS,
    evaluated: EXPECTED_ITEMS,
    cost: 1,
  };
  return {
    seed,
    authored: {
      ...sharedArm,
      recipe,
      learner: `authored-${seed}`,
      before: AUTHORED_BEFORE,
      after: AUTHORED_AFTER,
    },
    control: {
      ...sharedArm,
      recipe: "baseline-recipe",
      learner: `control-${seed}`,
      before: CONTROL_BEFORE,
      after: CONTROL_AFTER,
    },
  };
}

function buildTransferPanel(
  recipe: string,
  operation: string,
  decisionId: string,
): Readonly<Record<string, unknown>> {
  return {
    split: "training",
    recipe,
    reference: "baseline-recipe",
    diagnostic: "route-probe",
    operation,
    version: 1,
    decision: decisionId,
    role: ARCHITECT_ROLE,
    checkpoint: ARCHITECT_CHECKPOINT,
    qualityPassed: true,
    uncertainty: UNCERTAINTY,
    pairs: [buildTransferPair(recipe, "east"), buildTransferPair(recipe, "west")],
  };
}

async function handleEvaluatorLine(line: string): Promise<void> {
  const { id, name, subject: rawSubject, arguments: args }: PeerRequest = JSON.parse(line);
  let subject = rawSubject;
  if (typeof args?.subject === "string" && args.subject.length > 0) {
    ({ subject } = args);
  }
  if (name === "proposeBase") {
    const fields = { subject: "base-draft", code: "ok", suite: "prep@1" };
    await Bun.stdout.write(`${JSON.stringify({ id, outcome: "proposed", fields })}\n`);
    return;
  }
  if (name === "gradeShared") {
    let contributor = "";
    if (typeof args?.contributor === "string") {
      ({ contributor } = args);
    }
    const fields = { subject, contributor, code: "ok", suite: "shared@1" };
    await Bun.stdout.write(`${JSON.stringify({ id, outcome: "sharedGraded", fields })}\n`);
    return;
  }
  if (name === "assessTransfer") {
    if (typeof args?.decisionId !== "string" || typeof args.operation !== "string") {
      throw new Error("Missing panel identity");
    }
    const panel = buildTransferPanel(subject, args.operation, args.decisionId);
    const fields = {
      subject,
      code: "complete",
      suite: "transfer@1",
      split: "training",
      comparison: JSON.stringify(panel),
    };
    await Bun.stdout.write(`${JSON.stringify({ id, outcome: "assessed", fields })}\n`);
    return;
  }
  const fields = { subject, code: "ok", suite: "isolated@1" };
  await Bun.stdout.write(`${JSON.stringify({ id, outcome: "graded", fields })}\n`);
}

async function runEvaluatorPeer(): Promise<void> {
  for await (const line of console) {
    if (line.trim().length > 0) {
      await handleEvaluatorLine(line);
    }
  }
}

async function runPolicyPeer(): Promise<void> {
  const menu: { readonly options: readonly string[] } = await Bun.stdin.json();
  const option = menu.options[0] ?? "primary";
  await Bun.stdout.write(`${JSON.stringify({ option })}\n`);
}

const CROSS_RUN_PEER: string = import.meta.path;

if (Bun.main === CROSS_RUN_PEER) {
  const mode = process.argv[2] ?? "";
  if (mode === "evaluator") {
    await runEvaluatorPeer();
  } else if (mode === "policy") {
    await runPolicyPeer();
  } else {
    throw new Error(`Unknown cross-run peer mode: ${mode}`);
  }
}

export { ARCHITECT_CHECKPOINT, ARCHITECT_ROLE, CROSS_RUN_PEER, EXPECTED_TRANSFER_GAIN };
