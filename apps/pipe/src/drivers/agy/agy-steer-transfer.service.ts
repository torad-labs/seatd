import { numberField, parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import { bodyOfRead } from "../../acp/acp-prompt-read-match.policy.ts";
import type { Command, Dispatch, Observe } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

interface Part {
  readonly id: string;
  readonly text: string;
}
interface Address {
  readonly request: string;
  readonly root: string;
  readonly step: number;
  readonly notices: Set<string>;
  readonly tail: Part[];
  head?: Part;
}
interface Receipt {
  readonly root: string;
  readonly step: number;
  readonly ordered: readonly Part[];
}
type Input = Extract<Command, { kind: "submit" | "steer" | "defer" }>;
const TRANSFER_DEADLINE_MS = 30_000;
const MAX_PARTS = 64;
const MAX_CHARACTERS = 1_048_576;

/** Accept evidence only for the complete ordered suffix after this question on this owner. */
function pickupSteps(receipt: Receipt, body: string): number[] {
  const steps: number[] = [];
  for (const line of body.split("\n")) {
    const row = parseJsonRecordLine(line);
    const step = numberField(row, "step_index");
    if (row?.type === "USER_INPUT" && step !== undefined && step > receipt.step) {
      const content = bodyOfRead({
        content: stringField(row, "content"),
        isTruncated: row.truncated === true,
      });
      const prior = steps.at(-1) ?? receipt.step;
      if (
        row.status !== "DONE" ||
        !Number.isSafeInteger(step) ||
        step <= prior ||
        content === undefined ||
        content !== receipt.ordered[steps.length]?.text
      ) {
        return [];
      }
      steps.push(step);
    }
  }
  if (steps.length === receipt.ordered.length) {
    return steps;
  }
  return [];
}

/**
 * A multipart reply to one open native question. No replay, independent scheduling, or transfer
 * across turns. A next fragment is inert until the now head closes the exact advertised span.
 * Only the first following root hook can consume it. Receipt verification lasts until that turn ends.
 */
class SteerTransfer {
  private question: Address | undefined;
  private dispatch: Receipt | undefined;
  private receipt: Receipt | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly observe: Observe;

  constructor(observe: Observe) {
    this.observe = observe;
  }

  attach(request: string, run: AgyHookRun): void {
    if (run.root !== run.conversation || this.receipt !== undefined || this.dispatch !== undefined) {
      return;
    }
    if (this.question !== undefined) {
      this.abort();
      return;
    }
    this.question = { request, root: run.root, step: run.step ?? 0, notices: new Set(), tail: [] };
  }
  notice(command: Extract<Command, { kind: "waiting" }>): void {
    const q = this.question;
    if (q === undefined) {
      return;
    }
    if (
      !command.isWaiting ||
      command.previews.length > 0 ||
      q.tail.length > 0 ||
      q.head !== undefined ||
      q.notices.size >= MAX_PARTS
    ) {
      this.abort();
      return;
    }
    q.notices.add(command.id);
  }

  fragment(command: Input): Dispatch {
    const q = this.question;
    if (q === undefined || q.notices.size === 0) {
      return "unsupported";
    }
    if (q.head?.id === command.id || q.tail.some((p) => p.id === command.id)) {
      this.abort();
      return "transferring";
    }
    if (q.head !== undefined || command.kind === "submit") {
      this.abort();
      return "invalid";
    }
    const part = { id: command.id, text: command.parts.join("") };
    const size = q.tail.reduce((sum, p) => sum + p.text.length, part.text.length);
    const isHead = command.kind === "steer";
    const expected = q.notices.size - 1;
    if (
      size > MAX_CHARACTERS ||
      (isHead && q.tail.length !== expected) ||
      (!isHead && (command.kind !== "defer" || command.priority !== "next" || q.tail.length >= expected))
    ) {
      this.abort();
      return "scope_mismatch";
    }
    if (this.timer === undefined) {
      this.timer = setTimeout((): void => this.abort(), TRANSFER_DEADLINE_MS);
    }
    if (isHead) {
      q.head = part;
    } else {
      q.tail.push(part);
    }
    return "transferring";
  }

  /** Only an addressed, valid answer can lead to another root invocation. */
  release(request: string, isAnswered: boolean): void {
    const q = this.question;
    if (q === undefined || q.request !== request) {
      return;
    }
    if (!isAnswered || q.head === undefined) {
      this.abort();
      return;
    }
    this.question = undefined;
    this.dispatch = { root: q.root, step: q.step, ordered: [q.head, ...q.tail] };
  }
  handoff(run: AgyHookRun): boolean {
    const batch = this.dispatch;
    if (
      !batch ||
      run.event !== "PreInvocation" ||
      run.conversation !== batch.root ||
      run.root !== batch.root
    ) {
      return false;
    }
    this.dispatch = undefined;
    this.clear();
    this.receipt = batch;
    run.answer({ injectSteps: batch.ordered.map(({ text }) => ({ userMessage: text })) });
    for (const { id } of batch.ordered) {
      this.observe({ kind: "transferred", id });
    }
    return true;
  }
  confirm(read: (root: string) => Promise<string>): Promise<void> | undefined {
    const current = this.receipt;
    if (current === undefined) {
      this.abort();
      return undefined;
    }
    const check = (body: string): void => {
      if (this.receipt !== current) {
        return;
      }
      const steps = pickupSteps(current, body);
      if (steps.length === 0) {
        this.abort();
        return;
      }
      this.receipt = undefined;
      for (const [i, part] of current.ordered.entries()) {
        const step = steps[i];
        if (step !== undefined) {
          this.observe({ kind: "pickup", id: part.id, step });
        }
      }
    };
    return read(current.root).then(check, (error: unknown): void => {
      if (!(error instanceof Error)) {
        throw error;
      }
      check("");
    });
  }
  /** A mutation cannot be applied through native print. Invalidate the affected open transfer. */
  invalidate(target?: string): void {
    const q = this.question;
    const parts = this.dispatch?.ordered ?? q?.tail ?? [];
    if (
      this.receipt === undefined &&
      (target === undefined || q?.head?.id === target || parts.some((part) => part.id === target))
    ) {
      this.abort();
    }
  }
  private clear(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = undefined;
  }
  abort(): void {
    this.clear();
    const q = this.question;
    const parts = this.receipt?.ordered ?? this.dispatch?.ordered ?? q?.tail ?? [];
    let reason: "uncertain" | "expired" = "expired";
    if (this.receipt !== undefined) {
      reason = "uncertain";
    }
    this.question = undefined;
    this.dispatch = undefined;
    this.receipt = undefined;
    if (q?.head !== undefined) {
      this.observe({ kind: "unavailable", reason, id: q.head.id, isInput: true });
    }
    for (const { id } of parts) {
      this.observe({ kind: "unavailable", reason, id, isInput: true });
    }
  }
}

export { SteerTransfer };
