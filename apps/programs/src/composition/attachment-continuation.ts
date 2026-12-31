import { matchesShape } from "@seatd/program/schema-match";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { exportedFields } from "../run/child-result.policy.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import { projectContractReceipt } from "../run/cluster-order.policy.ts";
import type { PrecompiledProposalInput } from "../run/proposal-envelope.policy.ts";
import { precompileAttachmentTsProposal } from "../run/proposal-typescript.adapter.ts";
import type { Receipt, Request } from "../run/reactions.policy.ts";

interface Context {
  root?: string;
  store: WorkflowStore;
  links: Links;
  rows: Endpoints;
  journal: ReactionStore;
}

function isAttachmentSettled(ctx: Context, link: Link, result: ChildResult): boolean {
  if (link.batch === undefined) {
    return ctx.rows.read(link.child)?.settled === true;
  }
  return result.status !== "incomplete";
}

function isCleanSingleChild(ctx: Context, childRun: string): boolean {
  const row = ctx.rows.read(childRun);
  if (
    row === undefined ||
    row.settled !== true ||
    row.live === undefined ||
    row.fault !== undefined ||
    row.cleanupFault !== undefined ||
    row.exitFault !== undefined ||
    row.cancelled === true ||
    row.isRetiring === true
  ) {
    return false;
  }
  const { cut } = ctx.journal.read(childRun);
  return (
    cut.phase === "closed" &&
    cut.invalidated === undefined &&
    (cut.cleanup === undefined || cut.cleanup === "proven")
  );
}

function isCleanBatchAttachment(ctx: Context, batchId: string): boolean {
  const hasBatches =
    ctx.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='batch_items'").get() !==
    null;
  if (!hasBatches) {
    return false;
  }
  const slots = ctx.store.db
    .query<{ run: string; state: string }, [string]>("SELECT run, state FROM batch_items WHERE client=?")
    .all(batchId);
  return (
    slots.length > 0 &&
    slots.every((slot) => {
      if (slot.state === "cancelled") {
        return true;
      }
      if (slot.state !== "settled") {
        return false;
      }
      return isCleanSingleChild(ctx, slot.run);
    })
  );
}

function isCleanAttachmentSettlement(ctx: Context, link: Link, result: ChildResult): boolean {
  if (result.status !== "success" && result.status !== "failure") {
    return false;
  }
  if (link.batch === undefined) {
    return isCleanSingleChild(ctx, link.child);
  }
  return isCleanBatchAttachment(ctx, link.child);
}

function hydratedChildResult(ctx: Context, link: Link, result: ChildResult): ChildResult {
  if (link.batch !== undefined || result.values !== undefined) {
    return result;
  }
  if (ctx.rows.read(link.child)?.live === undefined) {
    return result;
  }
  const { values } = ctx.journal.read(link.child).cut;
  if (values === undefined) {
    return result;
  }
  return { ...result, values };
}

function replyData(
  ctx: Context,
  request: Request,
  link: Link | Error,
  result: ChildResult,
): Pick<Receipt, "fields" | "application" | "attachment"> {
  if (link instanceof Error) {
    return {
      fields: { reason: link.message, status: "refused" },
      application: `refused:${request.fingerprint}`,
    };
  }
  const { child, digest, epoch } = link;
  const { reference, status } = result;
  const hydrated = hydratedChildResult(ctx, link, result);
  return {
    fields: { ...exportedFields(hydrated), child, digest },
    application: child,
    attachment: {
      child,
      digest,
      epoch,
      status,
      isSettled: isAttachmentSettled(ctx, link, result),
      ...(reference !== undefined && reference !== "" && { reference }),
    },
  };
}

function reply(ctx: Context, request: Request, link: Link | Error, result: ChildResult): ChildResult {
  const { run, action } = request;
  const row = ctx.rows.read(run);
  const { revision, cut } = ctx.journal.read(run);
  if (!row || row.cancelled || cut.phase !== "sent" || cut.request?.operation !== request.operation) {
    throw new Error("Stale child return");
  }
  const { contract } = row.plan.objective;
  const effect = contract?.effects[action];
  const [success, failure] = Object.keys(effect?.outcomes ?? {});
  let outcome = failure;
  if (result.status === "success") {
    outcome = success;
  }
  const schema = effect?.outcomes[outcome ?? ""];
  if (outcome === undefined || outcome === "" || !schema) {
    throw new Error("Attachment needs a declared success and refusal continuation");
  }
  const receipt = projectContractReceipt(row, request, {
    request,
    outcome,
    ...replyData(ctx, request, link, result),
  });
  if (
    result.status === "success" &&
    !matchesShape(schema, receipt.fields, { ...contract?.schemas, ...row.plan.schemas })
  ) {
    return reply(ctx, request, link, { status: "incomplete" });
  }
  ctx.journal.commit(run, revision, { input: { kind: "receipt", receipt }, at: Date.now() });
  return result;
}

/** Claim, immutable registration and the one-shot trigger are one local commit.
 * A proposal refusal also commits its debit and the typed reply together. */
function claimChild(
  ctx: Context,
  request: Request,
  options?: { readonly precompiled?: PrecompiledProposalInput },
): Link | undefined {
  return ctx.store.db
    .transaction(() => {
      const { run, binding } = request;
      const { cut, revision } = ctx.journal.read(run);
      if (
        cut.request?.operation !== request.operation ||
        !(cut.phase === "sent" || cut.phase === "committed")
      ) {
        return;
      }
      if (cut.phase === "committed") {
        ctx.journal.commit(run, revision, { input: { kind: "dispatch", binding }, at: Date.now() });
      }
      const result = ctx.links.continueRun(request, ctx.rows.broker, options);
      if (result instanceof Error) {
        reply(ctx, request, result, { status: "failure" });
        return;
      }
      return result;
    })
    .immediate();
}

async function claimChildAsync(
  ctx: Context,
  request: Request,
  options: { readonly signal: AbortSignal },
): Promise<Link | undefined> {
  const slot = `continuation:${Bun.SHA256.hash(JSON.stringify([request.action, request.operation]), "hex")}`;
  let precompiled: PrecompiledProposalInput | undefined;
  if (ctx.links.read(request.run, slot) === undefined) {
    const parentPlan = ctx.rows.read(request.run)?.plan ?? ctx.journal.admission(request.run).plan;
    precompiled = await precompileAttachmentTsProposal({
      root: ctx.root,
      broker: ctx.rows.broker,
      parentPlan,
      request,
      signal: options.signal,
    });
    options.signal.throwIfAborted();
  }
  return claimChild(ctx, request, { ...(precompiled !== undefined && { precompiled }) });
}

function returnChild(ctx: Context, link: Link, result: ChildResult): boolean {
  return ctx.store.db
    .transaction(() => {
      const current = ctx.links.parent(link.child);
      if (
        current?.state !== link.state ||
        current.epoch !== link.epoch ||
        current.result ||
        current.digest !== link.digest ||
        current.trigger !== link.trigger ||
        current.id !== link.id ||
        current.port !== link.port ||
        current.continuation !== link.continuation
      ) {
        return false;
      }
      const { cut } = ctx.journal.read(link.id);
      const at = Date.now();
      if (cut.phase === "closed" || cut.deadline <= at) {
        ctx.links.settle(link, { status: "cancelled" });
        return false;
      }
      if (link.continuation) {
        if (
          cut.phase !== "sent" ||
          cut.request?.operation !== link.trigger ||
          cut.request.attachment?.port !== link.port
        ) {
          ctx.links.settle(link, { status: "cancelled" });
          return false;
        }
        const settledResult = reply(ctx, cut.request, link, result);
        ctx.links.settle(link, settledResult, {
          isClean: isCleanAttachmentSettlement(ctx, link, settledResult),
        });
        return true;
      }
      if (cut.phase !== "waiting") {
        ctx.links.settle(link, { status: "cancelled" });
        return false;
      }
      const { input: subject, version } = ctx.journal.admission(link.id);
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
      ctx.links.settle(link, result, {
        isClean: isCleanAttachmentSettlement(ctx, link, result),
      });
      return true;
    })
    .immediate();
}

export { claimChild, claimChildAsync, returnChild };
