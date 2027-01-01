import type { Command, Dispatch, Observe, PromptReview } from "../../stream/operation.types.ts";
import { editor, type View } from "./agy-editor.policy.ts";
import type { Input, InputAddress, Write } from "./agy-terminal-keyboard.types.ts";
import { chooseMode, nextMode } from "./agy-terminal-mode.service.ts";
import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { handBack, recall, requeue, withoutTarget } from "./agy-terminal-recall.service.ts";
import { receipt } from "./agy-terminal-receipt.service.ts";
import { advanceInput, enterDelay, sendInput } from "./agy-terminal-write.service.ts";

type Control = Extract<Command, { kind: "queueUpdate" | "withdraw" | "promoteByInterrupt" }>;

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
    if (command.kind === "interrupt" && this.write && this.write.stage !== "review") {
      // AGY's cancel key is lost on a draft, and there is one until AGY has taken what is typed: a message, or its
      // queue while one message is taken out of it. A Stop comes once AGY has it.
      return this.write.done;
    }
    const messages = ["submit", "defer", "steer", "queueUpdate", "withdraw", "promoteByInterrupt"];
    if (![...messages, "selectMode", "addFolder"].includes(command.kind)) {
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
      if (w.stage === "recall" || w.stage === "mode") {
        // Whether AGY gave the message back, or took the mode, before it ended is not known.
        this.observe({ kind: "unavailable", id: w.id, reason: "uncertain" });
      } else if (w.target === undefined && !this.inputIds.has(w.id)) {
        this.observe({ kind: "lost", id: w.id });
      }
    }
    for (const id of this.inputIds.keys()) {
      this.observe({ kind: "lost", id });
    }
    this.inputIds.clear();
  }
  /** AGY, stopped, holds no message. Those it put in its editor, as `text`, go back to their sender, and the
   * names of those it dropped before they began are returned. */
  handBack(text: string): string[] {
    return handBack(this, text);
  }
  /** AGY's editor program asks what to leave in the editor: the queue without the message being taken back. None is
   * being taken back when AGY was stopped, and its editor is emptied. */
  edited(text: string): string | undefined {
    const w = this.write;
    if (w?.stage === "return") {
      // AGY has the rest already, and is about to queue it. Asked again, it keeps what it shows.
      return text;
    }
    if (w?.stage !== "recall") {
      return undefined;
    }
    return withoutTarget(this, w, text);
  }
  /** One of AGY's own commands, typed whole. AGY ignores an Enter that follows it too soon, as after any other. */
  typeLine(line: string): void {
    this.put(`${line}${this.ui.keys.submit}`);
    this.lastEnter = this.clock();
  }
  selectMode(command: Extract<Command, { kind: "selectMode" }>): Dispatch {
    return chooseMode(this, command);
  }
  submit(command: Input, review?: Promise<PromptReview>, immediateByDefault = false): Dispatch {
    return sendInput(this, command, review, immediateByDefault);
  }
  redraw(): void {
    this.keyboardChanged();
    requeue(this);
    const v = this.view();
    if (v) {
      advanceInput(this, v);
      nextMode(this, v);
    }
  }
  /** Send now is AGY's own key, typed once. AGY sends every message it holds queued, which the answer says.
   * Nothing is kept of the request: the transcript names each message AGY then reads. */
  control(command: Control): Dispatch {
    const { id, target } = command;
    // A message AGY already read is no longer here to send or to take back.
    const isHere = this.inputIds.get(target) !== undefined;
    if (command.kind === "withdraw") {
      if (isHere && this.view()?.isQueued === true) {
        return recall(this, command);
      }
      this.observe({ kind: "withdrawal", id, target, disposition: "kept_queued" });
      return "local";
    }
    if (command.kind === "queueUpdate" && (command.priority !== "now" || command.before !== undefined)) {
      return "no_transport";
    }
    if (!isHere) {
      return "unavailable";
    }
    this.put(this.ui.keys.alternate);
    this.observe({ kind: "ack", id, facts: { source: "native_key", sends: "all_queued" } });
    return "local";
  }
  // One native input may name more than one Desktop UUID.
  pickup(text: string, step: number, hasCover = false): string[] {
    return receipt(this, text, step, hasCover);
  }
}

export { TerminalDelivery };
