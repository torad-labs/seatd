import { matchesShape } from "@seatd/program/schema-match";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { exportedFields } from "../run/child-result.policy.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import { projectContractReceipt } from "../run/cluster-order.policy.ts";
import type { Request } from "../run/reactions.policy.ts";

interface Context {
  store: WorkflowStore;
  links: Links;
  rows: Endpoints;
  journal: ReturnType<typeof reactions>;
}

function reply(ctx: Context, request: Request, link: Link | Error, result: ChildResult): ChildResult {
  const { run, action } = request;
  const row = ctx.rows.read(run);
  const { revision, cut } = ctx.journal.read(run);
  if (!row || row.cancelled || cut.phase !== "sent" || cut.request?.operation !== request.operation) {
    throw new Error("Stale child return");
  }
  const contract = row.plan.objective.contract;
  const effect = contract?.effects[action];
  const [success, failure] = Object.keys(effect?.outcomes ?? {});
  const outcome = result.status === "success" ? success : failure;
  const schema = outcome && effect?.outcomes[outcome];
  if (!outcome || !schema) {
    throw new Error("Attachment needs a declared success and refusal continuation");
  }
  const fields = link instanceof Error
    ? { reason: link.message, status: "refused" }
    : { ...exportedFields(result), child: link.child, digest: link.digest };
  const receipt = projectContractReceipt(row, request, {
    request, outcome, fields,
    application: link instanceof Error ? "refused:" + request.fingerprint : link.child,
    ...(!(link instanceof Error) && {
      attachment: {
        child: link.child,
        digest: link.digest,
        epoch: link.epoch,
        status: result.status,
        settled: ctx.rows.read(link.child)?.settled === true,
        ...(result.reference && { reference: result.reference }),
      },
    }),
  });
  if (result.status === "success" && !matchesShape(schema, receipt.fields, { ...contract?.schemas, ...row.plan.schemas })) {
    return reply(ctx, request, link, { status: "incomplete" });
  }
  ctx.journal.commit(run, revision, { input: { kind: "receipt", receipt }, at: Date.now() });
  return result;
}

/** Claim, immutable registration and the one-shot trigger are one local commit.
 * A proposal refusal also commits its debit and the typed reply together. */
function claimChild(ctx: Context, request: Request): Link | undefined {
  return ctx.store.db.transaction(() => {
    const { run, binding } = request;
    const { cut, revision } = ctx.journal.read(run);
    if (cut.request?.operation !== request.operation || !(cut.phase === "sent" || cut.phase === "committed")) {
      return;
    }
    if (cut.phase === "committed") {
      ctx.journal.commit(run, revision, { input: { kind: "dispatch", binding }, at: Date.now() });
    }
    const result = ctx.links.continueRun(request, ctx.rows.broker);
    if (result instanceof Error) {
      reply(ctx, request, result, { status: "failure" });
      return;
    }
    return result;
  }).immediate();
}

function returnChild(ctx: Context, link: Link, result: ChildResult): boolean {
  return ctx.store.db.transaction(() => {
    const current = ctx.links.parent(link.child);
    if (current?.state !== link.state || current.epoch !== link.epoch || current.result ||
        current.digest !== link.digest || current.trigger !== link.trigger || current.id !== link.id ||
        current.port !== link.port || current.continuation !== link.continuation) {
      return false;
    }
    const { cut } = ctx.journal.read(link.id);
    const at = Date.now();
    if (cut.phase === "closed" || cut.deadline <= at) {
      ctx.links.settle(link, { status: "cancelled" });
      return false;
    }
    if (link.continuation) {
      if (cut.phase !== "sent" || cut.request?.operation !== link.trigger || cut.request.attachment?.port !== link.port) {
        ctx.links.settle(link, { status: "cancelled" });
        return false;
      }
      ctx.links.settle(link, reply(ctx, cut.request, link, result));
      return true;
    }
    if (cut.phase !== "waiting") {
      ctx.links.settle(link, { status: "cancelled" });
      return false;
    }
    const { input: subject, version } = ctx.journal.history(link.id).admission;
    const fact = {
      id: link.port,
      producer: link.port,
      generation: 1,
      subject,
      version,
      reference: result.reference ?? link.child,
      isPositive: result.status === "success",
      result,
    };
    ctx.journal.capture(link.id, { at, input: { kind: "observe", fact } });
    ctx.links.settle(link, result);
    return true;
  }).immediate();
}

export { claimChild, returnChild };
