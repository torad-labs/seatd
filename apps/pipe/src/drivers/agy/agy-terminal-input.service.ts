import type { Command, Dispatch, Observe, PromptReview } from "../../stream/operation.types.ts";
import { editor, type View } from "./agy-editor.policy.ts";
import { applyControl, receipt } from "./agy-terminal-gesture.service.ts";
import type { Action, Input, Write } from "./agy-terminal-keyboard.types.ts";
import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { requiresFullReceipt } from "./agy-terminal-text.policy.ts";
import { advanceInput, enterDelay, observePending, sendInput } from "./agy-terminal-write.service.ts";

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
  foldedAddress: string | undefined;
  readonly refs = new Map<string, string>();
  readonly witnessed = new Map<string, string>();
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
  private rootWake: ReturnType<typeof setTimeout> | undefined;
  lastEnter = Number.NEGATIVE_INFINITY;
  before: Promise<void> | undefined;
  unblock: (() => void) | undefined;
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
    const v = editor(this.frame(), Array.from(this.refs.values()), this.ui);
    if (v && this.matches(v)) {
      return v;
    }
    return undefined;
  }
  same(v: View, ids = Array.from(this.refs.keys())): boolean {
    return ids.length === v.rows.length && ids.every((id, i) => this.refs.get(id) === v.rows[i]);
  }
  release(w: Write): void {
    if (this.write !== w) {
      return;
    }
    clearTimeout(w.wake);
    this.write = undefined;
    w.release();
  }
  writable(command: Command): Promise<void> | undefined {
    if (!["submit", "defer", "steer", "queueUpdate", "withdraw"].includes(command.kind)) {
      return;
    }
    if (this.write || this.before !== undefined) {
      return this.write?.done ?? this.before;
    }
    if (
      (command.kind === "withdraw" || command.kind === "queueUpdate") &&
      this.refs.has(command.target) &&
      (this.first() !== command.target || (command.kind === "withdraw" && this.refs.size !== 1))
    ) {
      // A previously visible prefix can disappear before its transcript
      // arrives. Let that receipt resolve the remaining address. A real
      // non-head request in a complete view has no matching single-row gesture.
      const v = this.view();
      if (!v || v.draft || !this.same(v)) {
        return this.waitForChange();
      }
    }
    // A disappeared prompt or redraw is not a provider decision. Keep the
    // caller's original command in the binding, not a second copy of its data.

    if (command.kind === "defer" || command.kind === "steer" || command.kind === "submit") {
      return this.forInput(command);
    }
  }
  private forInput(command: Input): Promise<void> | undefined {
    const v = this.view();
    if (this.refs.size > 0 && (this.foldedAddress !== undefined || requiresFullReceipt(command))) {
      return this.waitForChange();
    }
    if (!v || v.draft || !this.same(v)) {
      return this.waitForChange();
    }
  }
  waitForChange(): Promise<void> {
    this.screenChange ??= Promise.withResolvers<void>();
    return this.screenChange.promise;
  }
  first(): string | undefined {
    return this.refs.keys().next().value;
  }
  has(id?: string): boolean {
    if (id === undefined) {
      return this.refs.size > 0;
    }
    return this.refs.has(id);
  }
  busy(): boolean {
    return Boolean(this.write ?? this.action);
  }
  ownerFinished(): void {
    // An owner result is authoritative even with incomplete input evidence.
    // Report unresolved addresses separately. Never synthesize an answer.
    this.keyboardChanged();
    // A terminal reply does not invalidate remaining native pending rows.
    // Do not lose an unissued control behind a transient overlay.
    if (this.action?.isIssued === true) {
      this.resolve("uncertain");
    }
    for (const id of this.refs.keys()) {
      this.observe({ kind: "unresolvedInput", id });
    }
  }
  fail(): void {
    clearTimeout(this.rootWake);
    this.rootWake = undefined;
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
    this.witnessed.clear();
    this.foldedAddress = undefined;
  }
  // Root sends are serialized only through the native input handoff.
  rootReady(): boolean {
    const delay = enterDelay(this);
    if (delay <= 0) {
      return true;
    }
    this.rootWake ??= setTimeout(() => {
      this.rootWake = undefined;
      this.keyboardChanged();
    }, delay);
    return false;
  }
  rootSent(): void {
    clearTimeout(this.rootWake);
    this.rootWake = undefined;
    this.lastEnter = this.clock();
  }
  submit(command: Input, review?: Promise<PromptReview>, immediateByDefault = false): Dispatch {
    return sendInput(this, command, review, immediateByDefault);
  }
  enter(w: Write, isAlternate = false): void {
    w.stage = "enter";
    this.refs.set(w.id, w.fingerprint);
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
    this.unblock?.();
    this.before = undefined;
    this.unblock = undefined;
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
    const ids = Array.from(this.refs.keys());
    if (command.kind === "withdraw" && command.task !== undefined) {
      return "scope_mismatch";
    }
    if (command.kind === "queueUpdate" && (command.priority !== "now" || command.before !== undefined)) {
      return "no_transport";
    }
    if (!this.refs.has(target)) {
      return "unavailable";
    }
    // Installed LV → r1 receives (pressed UUID, group) but sends the
    // first eligible UUID even for a button on the last row. Do not turn
    // an unrelated single UUID, especially Cancel, into a group operation.
    if (this.foldedAddress !== undefined || ids[0] !== target || (!promote && ids.length !== 1)) {
      return "scope_mismatch";
    }
    if (this.action) {
      if (this.action.id === id) {
        return "requested";
      }
      return "uncertain";
    }
    const lock = Promise.withResolvers<void>();
    this.before = lock.promise;
    this.unblock = lock.resolve;
    let selectedVerb: "promote" | "recall";
    if (promote) {
      selectedVerb = "promote";
    } else {
      selectedVerb = "recall";
    }
    this.action = { id, target, count: ids.length, isIssued: false, kind: selectedVerb };
    this.redraw();
    return "requested";
  }
  // One AGY user step is one receipt, even when it covers multiple IDs.
  // Correlate only a witnessed ordered prefix, never a text search or split.
  pickup(text: string, step: number): boolean {
    return receipt(this, text, step);
  }
}

export { TerminalDelivery };
