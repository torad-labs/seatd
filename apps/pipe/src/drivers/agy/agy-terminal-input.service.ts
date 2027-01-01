import type { Command, Dispatch, Observe, PromptReview } from "../../stream/operation.types.ts";
import { editor, type View } from "./agy-editor.policy.ts";
import type { Input, InputAddress, Write } from "./agy-terminal-keyboard.types.ts";
import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { receipt } from "./agy-terminal-receipt.service.ts";
import { advanceInput, enterDelay, sendInput } from "./agy-terminal-write.service.ts";

type Control = Extract<Command, { kind: "queueUpdate" }>;

interface Keyboard {
  readonly ui?: TerminalProfile;
  observe: Observe;
  put(keys: string): void;
  frame(): string;
  matches(view: View): boolean;
  clock?(): number;
}
/** Addresses bridge the UUID-less terminal wire until the native input appears.
 * No prompt body or command callback survives the physical write. AGY holds its
 * own queue: this keyboard keeps no copy of it and no request waiting on it. */
class TerminalDelivery {
  readonly inputIds = new Map<string, InputAddress>();
  write: Write | undefined;
  screenChange: PromiseWithResolvers<void> | undefined;
  keyboardChanged(): void {
    this.screenChange?.resolve();
    this.screenChange = undefined;
  }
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
    const view = editor(this.frame(), this.ui);
    if (view && this.matches(view)) {
      return view;
    }
    return undefined;
  }
  release(w: Write): void {
    if (this.write !== w) {
      return;
    }
    clearTimeout(w.wake);
    this.write = undefined;
    w.release();
    this.keyboardChanged();
  }
  /** A key is typed at a free editor only: after the message being typed, and never onto a draft or an overlay. */
  writable(command: Command): Promise<void> | undefined {
    if (!["submit", "defer", "steer", "queueUpdate"].includes(command.kind)) {
      return;
    }
    if (this.write) {
      return this.write.done;
    }
    if (this.view()?.draft !== "") {
      return this.waitForChange();
    }
  }
  waitForChange(): Promise<void> {
    this.screenChange ??= Promise.withResolvers<void>();
    return this.screenChange.promise;
  }
  /** A wait for what is left of the gap AGY wants between two Enter presses; none when it takes one now. */
  spaced(): Promise<void> | undefined {
    const gap = enterDelay(this);
    if (gap > 0) {
      return new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, gap);
      });
    }
  }
  has(id?: string): boolean {
    if (id === undefined) {
      return this.inputIds.size > 0;
    }
    return this.inputIds.has(id);
  }
  // A message under review has typed nothing yet. One being typed owns the editor until AGY draws it blank.
  usesEditor(): boolean {
    return this.write !== undefined && (this.write.stage !== "review" || !this.view());
  }
  busy(): boolean {
    return this.write !== undefined;
  }
  fail(): void {
    this.keyboardChanged();
    const w = this.write;
    if (w) {
      this.release(w);
      if (!this.inputIds.has(w.id)) {
        this.observe({ kind: "lost", id: w.id });
      }
    }
    for (const id of this.inputIds.keys()) {
      this.observe({ kind: "lost", id });
    }
    this.inputIds.clear();
  }
  /** AGY, stopped, holds no message: it dropped an input it had not begun, and put what it held queued back in
   * its own editor. So every address ends here, and each message is named once for its sender to take back. */
  giveBack(): { id: string; kind: Input["kind"] }[] {
    const given = Array.from(this.inputIds, ([id, address]) => ({ id, kind: address.kind }));
    this.inputIds.clear();
    return given;
  }
  submit(command: Input, review?: Promise<PromptReview>, immediateByDefault = false): Dispatch {
    return sendInput(this, command, review, immediateByDefault);
  }
  redraw(): void {
    this.keyboardChanged();
    const v = this.view();
    if (v) {
      advanceInput(this, v);
    }
  }
  /** Send now is AGY's own key, typed once. AGY sends every message it holds queued, which the answer says.
   * Nothing is kept of the request: the transcript names each message AGY then reads. */
  control(command: Control): Dispatch {
    if (command.priority !== "now" || command.before !== undefined) {
      return "no_transport";
    }
    // A message AGY already read is no longer here to send.
    if (this.inputIds.get(command.target) === undefined) {
      return "unavailable";
    }
    this.put(this.ui.keys.alternate);
    this.observe({ kind: "ack", id: command.id, facts: { source: "native_key", sends: "all_queued" } });
    return "local";
  }
  // One native input may name more than one Desktop UUID.
  pickup(text: string, step: number, hasCover = false): string[] {
    return receipt(this, text, step, hasCover);
  }
}

export { TerminalDelivery };
