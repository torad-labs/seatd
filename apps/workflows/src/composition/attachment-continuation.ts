import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { projectContractReceipt } from "../run/cluster-order.policy.ts";
import type { Request } from "../run/reactions.policy.ts";

interface Context {
  store: WorkflowStore;
  links: Links;
  rows: Endpoints;
  journal: ReturnType<typeof reactions>;
}

function reply(ctx: Context, request: Request, result: Link | Error, reference?: string): void {
  const { run, action } = request;
  const row = ctx.rows.read(run);
  const { revision, cut } = ctx.journal.read(run);
  if (!row || row.cancelled || cut.phase !== "sent" || cut.request?.operation !== request.operation) {
    return;
  }
  const effect = row.plan.objective.contract?.effects[action];
  const [success, failure] = Object.keys(effect?.outcomes ?? {});
  let outcome = success;
  if (reference === undefined) {
    outcome = failure;
  }
  if (!outcome) {
    throw new Error("Attachment needs a declared success and refusal continuation");
  }
  let application = "refused:" + request.fingerprint;
  let fields: Record<string, string>;
  if (result instanceof Error) {
    fields = { reason: result.message };
  } else {
    application = result.child;
    fields = { child: result.child, digest: result.digest, ref: reference ?? "", reason: "Child did not complete" };
  }
  const receipt = projectContractReceipt(row, request, {
    request, application, outcome, fields,
    ...(!(result instanceof Error) && {
      attachment: {
        child: result.child,
        digest: result.digest,
        epoch: result.epoch,
        settled: ctx.rows.read(result.child)?.settled === true,
        ...(reference !== undefined && { reference }),
      },
    }),
  });
  ctx.journal.commit(run, revision, { input: { kind: "receipt", receipt }, at: Date.now() });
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
      reply(ctx, request, result);
      return;
    }
    return result;
  }).immediate();
}

function returnChild(ctx: Context, link: Link, reference?: string): void {
  ctx.store.db.transaction(() => {
    if (ctx.links.parent(link.child)?.state !== "running") {
      return;
    }
    const { cut } = ctx.journal.read(link.id);
    if (cut.phase !== "sent" || cut.request?.operation !== link.trigger || cut.request.attachment?.port !== link.port) {
      ctx.links.complete(link.child, "cancelled");
      return;
    }
    reply(ctx, cut.request, link, reference);
    ctx.links.complete(link.child, reference === undefined ? "failed" : "returned");
  }).immediate();
}

export { claimChild, returnChild };
