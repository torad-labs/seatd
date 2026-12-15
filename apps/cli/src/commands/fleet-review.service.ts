import { FLEET_CAPABILITY, type FleetRequest, type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import { fleetCheckVerifier } from "@seatd/protocol/fleet-fields";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { worktreeRoot } from "../adapters/host-files/fleet-changes.adapter.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import { printOut, type ReportContext, reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import { cellSafe } from "../style/cells.policy.ts";
import { inspectReport, prepareReviewCheck, reviewWorktree } from "./fleet-review.adapter.ts";

type ReviewContext = CommandContext & { readonly root: string };
type ReviewRequest = Extract<FleetRequest, { action: "show" | "verify" | "check-failed" }>;
type Reply = Extract<ReturnType<typeof readFleetReply>, { ok: true }>["value"];
type Inspection = Awaited<ReturnType<typeof inspectReport>> & {
  readonly repo: string;
  readonly task: FleetTask;
  readonly check?: { readonly program: string; readonly exitCode: number; readonly digest: string };
};

function isTaskReply(reply: Reply): reply is JsonObject & { readonly task: FleetTask } {
  return typeof reply.cursor !== "string";
}

function refused(reason: string): CliFailure {
  return { exitCode: EXIT_CODE.refused, error: "REVIEW_FAILED", reason };
}

// Show is manager-only. Verification is an attempt-specific transition, not a local
// success inferred from a zero exit code. Confirm the daemon saved this evidence.
async function requestTask(
  request: ReviewRequest,
  context: ReviewContext,
): Promise<Result<FleetTask, CliFailure>> {
  const outcome = await context.client.call("fleet", { args: request, read: readFleetReply });
  if (!outcome.ok) {
    return err(failureOf(outcome.error));
  }
  if (!isTaskReply(outcome.value)) {
    return err(refused("the daemon did not return a task"));
  }
  const { task } = outcome.value;
  if (task.id !== request.id || task.attempt !== request.attempt) {
    return err(refused("the daemon returned a different task attempt"));
  }
  return ok(task);
}

function linesOf(review: Inspection): string[] {
  const { task, commit, files, head, repo, isClean, check } = review;
  let status = "dirty";
  if (isClean) {
    status = "clean";
  }
  const lines = [
    `${task.id}#${task.attempt}  ${task.state}  ${cellSafe(repo)}`,
    `commit ${commit}`,
    `HEAD   ${head}  ${status}`,
    `${files.length} changed files`,
    ...files.map((file) => `  ${cellSafe(JSON.stringify(file))}`),
  ];
  if (check !== undefined) {
    lines.push(`check ${cellSafe(check.program)} exited ${check.exitCode}`);
  }
  if (task.check !== undefined) {
    lines.push(`evidence ${fleetCheckVerifier(task.check)}`);
  } else if (task.verifier !== undefined) {
    lines.push(`evidence ${task.verifier}`);
  }
  return lines;
}

function finish(report: ReportContext, review: Inspection, failure?: CliFailure): number {
  if (failure === undefined) {
    if (report.isJson) {
      return reportSuccess(report, viewOf({ wire: { ...review }, out: [] }));
    }
    return reportSuccess(report, viewOf({ wire: { ...review }, out: linesOf(review) }));
  }
  if (!report.isJson) {
    for (const line of linesOf(review)) {
      printOut(report.output, line);
    }
  }
  return reportFailure(report, { failure, result: { ...review } });
}

function reasonOf(error: unknown): CliFailure {
  if (error instanceof Error) {
    return refused(error.message);
  }
  return refused(String(error));
}

// A local check can outlive the authenticated idle lease. Publish once on a
// fresh connection to the original root, never by rerunning the check.
async function publish(
  request: ReviewRequest,
  context: ReviewContext,
): Promise<Result<FleetTask, CliFailure>> {
  const opened = await connectToDaemon({ rootFlag: context.root, env: context.environment.env });
  if (!opened.ok) {
    return opened;
  }
  const client = opened.value;
  try {
    if (!client.hasCapability(FLEET_CAPABILITY)) {
      return err(refused("daemon does not offer fleet-v1"));
    }
    return await requestTask(request, { ...context, client });
  } finally {
    client.close();
  }
}

async function recordCheck(
  review: Inspection,
  evidence: Required<NonNullable<FleetTask["check"]>>,
  context: ReviewContext,
): Promise<number> {
  const { task } = review;
  const { report } = context;
  const verifier = fleetCheckVerifier(evidence);
  const saved = await publish(
    { action: "verify", id: task.id, attempt: task.attempt, verifier, check: evidence },
    context,
  );
  if (!saved.ok) {
    return finish(report, review, saved.error);
  }
  if (saved.value.artifact !== task.artifact) {
    return finish(report, review, refused("the verified artifact differs from the report"));
  }
  const confirmed = saved.value;
  if (
    confirmed.state !== "verified" ||
    (task.verifier !== undefined && confirmed.verifier !== task.verifier) ||
    confirmed.check?.commit !== evidence.commit ||
    confirmed.check.digest !== evidence.digest ||
    confirmed.check.program !== evidence.program
  ) {
    return finish(report, review, refused("the daemon did not confirm this check evidence"));
  }
  return finish(report, { ...review, task: confirmed });
}

async function checked(review: Inspection, program: string, context: ReviewContext): Promise<number> {
  const { repo, commit, task } = review;
  const { report, environment } = context;
  if (task.check !== undefined && task.check.program === undefined) {
    return finish(report, review, refused("the saved check has an unknown program; cannot confirm --check"));
  }
  if (task.check === undefined && (!review.isClean || review.head !== commit)) {
    return finish(report, review, refused("--check requires a clean HEAD at the reported commit"));
  }
  let plan: Awaited<ReturnType<typeof prepareReviewCheck>>;
  try {
    plan = await prepareReviewCheck({
      repo,
      program,
      env: environment.env,
      resolve: (path: string) => worktreeRoot(path, environment.cwd),
    });
  } catch (error) {
    return finish(report, review, reasonOf(error));
  }
  if (task.check !== undefined) {
    if (task.check.program !== plan.identity) {
      return finish(report, review, refused("the saved check is for a different program"));
    }
    return finish(report, review);
  }
  let check: Awaited<ReturnType<typeof plan.run>>;
  let after: Inspection;
  try {
    context.client.close();
    check = await plan.run();
    after = { ...review, check: { program, ...check }, ...(await reviewWorktree(repo)) };
  } catch (error) {
    return reportFailure(report, { failure: reasonOf(error) });
  }
  const isUnchanged = after.isClean && after.head === commit;
  if (check.exitCode !== 0) {
    if (isUnchanged) {
      // A missing or older daemon cannot change the check's verdict.
      await publish(
        {
          action: "check-failed",
          id: task.id,
          attempt: task.attempt,
          exitCode: check.exitCode,
          commit,
          digest: check.digest,
        },
        context,
      ).catch((error: unknown) => err(reasonOf(error)));
    }
    return finish(report, after, refused(`the check exited ${check.exitCode}`));
  }
  if (!isUnchanged) {
    return finish(report, after, refused("HEAD or the working tree changed during the check"));
  }
  return recordCheck(after, { commit, digest: check.digest, program: plan.identity }, context);
}

export async function reviewFleet(
  input: { readonly id: string; readonly attempt: number; readonly repo: string; readonly check?: string },
  context: ReviewContext,
): Promise<number> {
  const { report, environment } = context;
  const { id, attempt, check } = input;
  const shown = await requestTask({ action: "show", id, attempt }, context);
  if (!shown.ok) {
    return reportFailure(report, { failure: shown.error });
  }
  const task = shown.value;
  if (!((task.state === "reported" || task.state === "verified") && task.artifact !== undefined)) {
    return reportFailure(report, { failure: refused("this attempt has no report awaiting review") });
  }
  if (input.repo.trim() === "") {
    return reportFailure(report, { failure: refused("review requires an explicit repository root") });
  }
  let review: Inspection;
  try {
    const repo = worktreeRoot(input.repo, environment.cwd);
    review = { task, repo, ...(await inspectReport(repo, task.artifact)) };
  } catch (error) {
    return reportFailure(report, { failure: reasonOf(error) });
  }
  // An abbreviated report may resolve differently in another checkout.
  if (task.check !== undefined && task.check.commit.toLowerCase() !== review.commit) {
    return finish(report, review, refused("the saved check is for a different commit"));
  }
  if (check === undefined) {
    return finish(report, review);
  }
  return checked(review, check, { ...context, environment: { ...environment, env: { ...environment.env } } });
}
