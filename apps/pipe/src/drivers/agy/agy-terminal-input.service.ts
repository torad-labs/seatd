import type { Command, Dispatch, Observe, PromptReview } from "../../stream/operation.types.ts";
import { editor, type View } from "./agy-editor.policy.ts";
import { applyControl, receipt } from "./agy-terminal-gesture.service.ts";
import type { Action, Input, Receipt, Write } from "./agy-terminal-keyboard.types.ts";
import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { advanceInput, observePending, sendInput } from "./agy-terminal-write.service.ts";

type Control = Extract<Command, { kind: "withdraw" | "queueUpdate" }>;

interface Keyboard {
  readonly ui?: TerminalProfile;
  observe: Observe;
  put(keys: string): void;
  frame(): string;
  matches(view: View): boolean;
  clock?(): number;
}
/** Only ephemeral receipts. The native terminal owns all pending content.
 * No retained prompt, timer-based batch, reconstructed draft or retry. */
class TerminalDelivery {
  readonly refs = new Map<string, Receipt>();
  action: Action | undefined;
  write: Write | undefined;
  screenChange: PromiseWithResolvers<void> | undefined;
  keyboardChanged(): void {
    this.screenChange?.resolve();
    this.screenChange = undefined;
  }
  // One display delta for diagnostics only. Counts never authorize input.
  visibleCount = 0;
  readonly ui: TerminalProfile;
  lastEnter = Number.NEGATIVE_INFINITY;
  readonly observe: Observe;
  readonly put: (keys: string) => void;
  readonly frame: () => string;
  readonly matches: (view: View) => boolean;
  readonly clock: () => number;

  constructor({
    ui = defaultTerminal,
    observe,
    put,
    frame,
    matches,
    clock = (): number => performance.now(),
  }: Keyboard) {
    this.ui = ui;
    this.observe = observe;
    this.put = put;
    this.frame = frame;
    this.matches = matches;
    this.clock = clock;
  }
  view(): View | undefined {
    const v = editor(
      this.frame(),
      Array.from(this.refs.values(), (ref) => ref.fingerprint),
      this.ui,
    );
    if (v && this.matches(v)) {
      return v;
    }
    return undefined;
  }
  same(v: View, ids = Array.from(this.refs.keys())): boolean {
    return ids.length === v.rows.length && ids.every((id, i) => this.refs.get(id)?.fingerprint === v.rows[i]);
  }
  release(w: Write): void {
    if (this.write !== w) {
      return;
    }
    clearTimeout(w.wake);
    this.write = undefined;
    w.type = undefined;
    w.release();
    this.keyboardChanged();
  }
  writable(command: Command): Promise<void> | undefined {
    if (!["submit", "defer", "steer", "queueUpdate", "withdraw"].includes(command.kind)) {
      return;
    }
    if (this.write) {
      return this.write.done;
    }
    // A key gesture must address exactly the native rows present at click time.
    // A missing transcript cannot reserve the writer once those rows depart.
    if (this.action && this.action.hasDeparted !== true) {
      return this.waitForChange();
    }
    // Only addressed gestures need to match pending rows.
    if (["defer", "steer", "submit"].includes(command.kind) && this.view()?.draft !== "") {
      return this.waitForChange();
    }
  }
  waitForChange(): Promise<void> {
    this.screenChange ??= Promise.withResolvers<void>();
    return this.screenChange.promise;
  }
  has(id?: string): boolean {
    if (id === undefined) {
      return this.refs.size > 0;
    }
    return this.refs.has(id);
  }
  // A review or unconfirmed promotion has no draft of its own. Recall,
  // typing, and the first post-Enter redraw can still change the editor.
  usesEditor(): boolean {
    return (
      (this.write !== undefined && this.write.stage !== "review") ||
      (this.action !== undefined && this.action.kind !== "promote" && this.action.isIssued)
    );
  }
  busy(): boolean {
    return Boolean(this.write ?? this.action);
  }
  ownerFinished(): void {
    // An owner result is authoritative even with incomplete input evidence.
    // Report unresolved addresses separately. Never synthesize an answer.
    this.keyboardChanged();
    if (this.action) {
      this.resolve("uncertain");
    }
    for (const id of this.refs.keys()) {
      this.observe({ kind: "unresolvedInput", id });
    }
  }
  fail(): void {
    this.keyboardChanged();
    const w = this.write;
    if (w) {
      this.release(w);
      if (!this.refs.has(w.id)) {
        this.observe({ kind: "lost", id: w.id });
      }
    }
    if (this.action) {
      this.resolve("uncertain");
    }
    for (const id of this.refs.keys()) {
      this.observe({ kind: "lost", id });
    }
    this.refs.clear();
  }
  submit(command: Input, review?: Promise<PromptReview>, immediateByDefault = false): Dispatch {
    return sendInput(this, command, review, immediateByDefault);
  }
  enter(w: Write, isAlternate = false): void {
    w.stage = "enter";
    this.refs.set(w.id, { fingerprint: w.fingerprint, length: w.length, isAtIdle: false, isDirected: false });
    this.lastEnter = this.clock();
    let selectedEnter: string;
    if (isAlternate) {
      selectedEnter = this.ui.keys.alternate;
    } else {
      selectedEnter = this.ui.keys.submit;
    }
    this.put(selectedEnter);
  }
  redraw(): void {
    this.keyboardChanged();
    const v = this.view();
    if (!v) {
      return;
    }

    observePending(this, v);
    if (!advanceInput(this, v)) {
      applyControl(this, v);
    }
  }
  confirmPromotion(): void {
    const a = this.action;
    if (!(a?.hasDeparted === true && a.isReceived === true)) {
      return;
    }
    this.observe({ kind: "nativePromotion", id: a.id, target: a.target, count: a.count });
    this.resolve("applied");
  }
  resolve(status: "applied" | "uncertain" | "recalled" | "too_late"): void {
    const a = this.action;
    if (!a) {
      return;
    }
    this.action = undefined;
    this.keyboardChanged();
    if (status === "uncertain") {
      this.observe({ kind: "unavailable", id: a.id, reason: "uncertain" });
    } else if (a.kind === "promote") {
      this.observe({ kind: "ack", id: a.id, facts: { outcome: status, source: "native_terminal" } });
    } else {
      let selectedDisposition: "already_read" | "native_recalled";
      if (status === "recalled") {
        selectedDisposition = "native_recalled";
      } else {
        selectedDisposition = "already_read";
      }
      this.observe({
        kind: "withdrawal",
        id: a.id,
        target: a.target,
        disposition: selectedDisposition,
      });
    }
  }
  control(command: Control): Dispatch {
    const { id, target } = command;
    const promote = command.kind === "queueUpdate";
    const all = Array.from(this.refs.keys());
    if (command.kind === "withdraw" && command.task !== undefined) {
      return "scope_mismatch";
    }
    if (command.kind === "queueUpdate" && (command.priority !== "now" || command.before !== undefined)) {
      return "no_transport";
    }
    const index = all.indexOf(target);
    if (index < 0) {
      return "unavailable";
    }
    const ids = all.slice(index);
    const view = this.view();
    // Address the suffix AGY still displays. A delayed transcript for an
    // earlier row cannot reorder the button press behind a later write.
    if (index > 0 && view && this.same(view, all)) {
      return "scope_mismatch";
    }
    // Installed LV → r1 receives (pressed UUID, group) but sends the
    // first eligible UUID even for a button on the last row. Do not turn
    // an unrelated single UUID, especially Cancel, into a group operation.
    if ((!promote && ids.length !== 1) || (promote && ids.some((key) => this.refs.get(key)?.isDirected))) {
      return "scope_mismatch";
    }
    return this.gesture(id, target, ids.length, promote);
  }
  private gesture(id: string, target: string, count: number, shouldPromote: boolean): Dispatch {
    if (this.action) {
      if (this.action.id === id) {
        return "requested";
      }
      return "uncertain";
    }
    let selectedVerb: "promote" | "recall";
    if (shouldPromote) {
      selectedVerb = "promote";
    } else {
      selectedVerb = "recall";
    }
    this.action = { id, target, count, isIssued: false, kind: selectedVerb };
    this.redraw();
    return "requested";
  }
  // One AGY user step is one receipt, even when it covers multiple IDs.
  // Correlate exact paste spans, never a substring match or preview.
  pickup(text: string, step: number): string[] {
    return receipt(this, text, step);
  }
}

export { TerminalDelivery };
