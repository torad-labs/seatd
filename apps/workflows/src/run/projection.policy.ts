import { isCoreFact, isCoreName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import type { ObserveNode, Output, WorkflowPlan, WorkflowTranslator } from "@seatd/workflow/plan";
import { selects } from "@seatd/workflow/selection";

const FAILED = new Set(["failed", "failure", "error", "refused", "uncertain", "lost", "incomplete"]);

function failed(value: unknown): boolean {
  return typeof value === "string" && FAILED.has(value);
}

function selected(translator: WorkflowTranslator | undefined, name: string, observer?: ObserveNode): boolean {
  return selects(translator, name) || (translator === undefined && observer?.fact === name);
}

function adapterEvent(
  translator: WorkflowTranslator | undefined,
  frame: Extract<PipeStreamV2Frame, { kind: "fact" }>,
  observer?: ObserveNode,
): Output | undefined {
  const { fact, payload, status } = frame;
  if (
    !(
      selected(translator, fact, observer) ||
      failed(status) ||
      failed(payload.status) ||
      failed(payload.outcome)
    )
  ) {
    return undefined;
  }
  if (isCoreName(fact) && !isCoreFact(adapterFactFromFrame(frame))) {
    throw new Error("invalid core fact in workflow projection");
  }
  // Seeing a prompt confers no delegated right to answer it.
  if (fact === "promptOpened" || fact === "promptSettled") {
    const { capability: _capability, delegate: _delegate, ...publicFields } = payload;
    return { ...frame, payload: publicFields };
  }
  return { ...frame };
}

// Selection is a read-only projection. It never replaces the raw frames used
// to prove managed entry, prompt ownership and the exact terminal reply.
function project(
  translator: WorkflowTranslator | undefined,
  frame: PipeStreamV2Frame,
  observer?: ObserveNode,
): Output | undefined {
  const { source, child, seq, at } = frame;
  const envelope = { source, child, seq, at };
  if (frame.kind === "fact") {
    return adapterEvent(translator, frame, observer);
  }
  if (frame.kind === "process" && frame.event !== "snapshot") {
    let fact = "processStarted";
    if (frame.event === "exited") {
      fact = "processExited";
    }
    if (selected(translator, fact, observer)) {
      const { pid, parentPid, coverage, code, signal } = frame;
      const payload = { pid, parentPid, coverage, code: code ?? null, signal: signal ?? null };
      return { ...envelope, fact, evidence: "process", payload };
    }
  }
  // The ledger deliberately marks a write uncertain *before* actuation.
  // That provisional receipt is not a failure or an accepted reply.
  if (frame.kind === "outcome" && ["failed", "refused"].includes(frame.status)) {
    const { actionId, generation, status, reason } = frame;
    const payload = { actionId, generation, status, reason: reason ?? null };
    return { ...envelope, fact: "actionFailed", evidence: "protocol", payload };
  }
  if (isBreak(frame) && !(frame.kind === "closed" && frame.isSealed)) {
    return { ...envelope, fact: "failure", evidence: "read", payload: { ...frame } };
  }
  return undefined;
}

/**
 * Whether nothing after this frame can be counted on: the session ended, or some of it was not recorded. A line of
 * the program's that its adapter could not read is on record as the program wrote it, and the ones after it are read.
 */
function isBreak(
  frame: PipeStreamV2Frame,
): frame is Extract<PipeStreamV2Frame, { kind: "gap" }> | Extract<PipeStreamV2Frame, { kind: "closed" }> {
  return frame.kind === "closed" || (frame.kind === "gap" && frame.reason !== "unreadable");
}

/** What broke off, in the words of the case it opens. */
function breakWords(frame: Extract<PipeStreamV2Frame, { kind: "gap" | "closed" }>): string {
  if (frame.kind === "gap") {
    return `${frame.reason}: ${frame.detail ?? "no more is known"}`;
  }
  return `it ended with exit code ${frame.code}`;
}

function readsFacts(plan: WorkflowPlan, id: string): boolean {
  return Object.values(plan.nodes).some((node) => {
    const reads = [...node.reads];
    if (node.kind === "human") {
      reads.push(...node.protects);
    }
    return reads.some((read) => read.field === "$pipeFacts" && read.node === id);
  });
}

export { breakWords, isBreak, project, readsFacts };
