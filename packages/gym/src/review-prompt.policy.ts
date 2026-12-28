import type { ReviewAuditInput, ReviewPromptOptions } from "./review.types.ts";

const DEFAULT_SKILL_PATH = "~/.agents/skills/training-audit/SKILL.md";

function lineFor(label: string, pathOrValue: string): string {
  const trimmed = pathOrValue.trim();
  if (trimmed.length === 0) {
    return `- ${label}: (none supplied for this event)`;
  }
  return `- ${label}: ${trimmed}`;
}

function buildReviewAuditPrompt(input: ReviewAuditInput, options?: ReviewPromptOptions): string {
  const skillPath = options?.skillPath?.trim() || DEFAULT_SKILL_PATH;
  const workingDir = options?.cwd?.trim() || "(current working directory)";
  const verdictOptions = options?.verdictOptions ?? [];
  const extraInstructions = options?.extraInstructions?.trim() ?? "";

  const lines = [
    "Run a read-only post-event training audit and return exactly ONE checked finding as JSON.",
    "",
    "## Mandatory protocol",
    `1. Read the training-audit skill instructions at \`${skillPath}\` first (or \`~/.claude/skills/training-audit/SKILL.md\` if linked there) and follow its methodology:`,
    "   - Reconstruct the claim, stage objective, baseline, and actual checkpoint.",
    "   - Audit 100% of available rollouts/tries (partition into mutually exclusive failure and win buckets; stream large JSONL files line by line rather than loading multi-GB files into memory).",
    "   - Audit activation/norm/routing/token-balance and MLflow metrics whenever present.",
    "   - If a prior prediction-vs-result ledger is supplied below, reconcile which earlier predictions held or failed before proposing the next change.",
    "   - Locate the earliest divergence, state the primary mechanism (`cause`) AND the strongest credible competing explanation (`strongestOtherCause`, including grader/parser/instrumentation faults), and bound the effect.",
    "2. Hard boundaries (OS-enforced & tool-confined):",
    "   - Read-only access only (`Read`, `Grep`, `Glob` within allowed evidence directories): do NOT edit, write, or delete any file.",
    "   - Sealed `confirm` evaluation splits are masked and off-limits; never attempt to locate, infer, or inspect sealed `confirm` cases.",
    "3. Output contract (strictly one JSON object matching `--json-schema`):",
    "   - `evidence`: exact counts, failure buckets, metric trajectories, and file/run references.",
    "   - `cause`: primary mechanistic cause supported by the evidence.",
    "   - `strongestOtherCause`: strongest competing explanation and how existing or next-round evidence distinguishes it.",
    '   - `proposedChange`: ONE concrete single change to try next against the current checkpoint on the same cases, OR `"no_change"` (`"No change needed"`) when the run should continue unchanged.',
    "   - `predictedResult`: specific falsifiable prediction on the next round.",
  ];
  if (verdictOptions.length > 0) {
    lines.push(
      `   - \`verdict\`: MUST be one of ${verdictOptions.map((option) => `"${option}"`).join(", ")}.`,
    );
  }
  if (extraInstructions.length > 0) {
    lines.push("", "## Campaign-specific instructions", extraInstructions);
  }
  lines.push(
    "",
    "## Event & artifact locations",
    `- Working directory: ${workingDir}`,
    lineFor("Trigger event", input.triggerEvent),
    lineFor("Tries / rollouts (train/dev)", input.triesPath),
    lineFor("Logs", input.logsPath),
    lineFor("Dataset / manifests (non-sealed)", input.dataPath),
    lineFor("MLflow tracking URI / DB", input.mlflowUri),
    lineFor("Prior predictions & results ledger", input.historyPath),
    lineFor("Context summary", input.contextSummary),
  );
  return lines.join("\n");
}

export { buildReviewAuditPrompt };
