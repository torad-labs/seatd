import type { AgyRoster } from "../../acp/acp.types.ts";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import type { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { NativeTerminal } from "../../composition/platform.ts";
import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { ChildWire } from "./agy-direct-child.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { DirectQueries } from "./agy-direct-queries.adapter.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import { hasWork, type View } from "./agy-editor.policy.ts";
import type { HeldTerminal } from "./agy-held-terminal.adapter.ts";
import type { Options } from "./agy-interactive.types.ts";
import { idle, pickerEditor } from "./agy-picker.policy.ts";
import { withTypedSkill } from "./agy-terminal-context.adapter.ts";
import { dispatchTerminal } from "./agy-terminal-dispatch.adapter.ts";
import { withFiles } from "./agy-terminal-files.adapter.ts";
import { TerminalDelivery } from "./agy-terminal-input.service.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";
import type { AskedQuestion, FsWatcher, Live } from "./agy-terminal-owner.types.ts";
import { isBeingDrawn, withdrawQuestion } from "./agy-terminal-question.adapter.ts";
import { disconnectReplies } from "./agy-terminal-transcript.adapter.ts";
import { redrawTerminal, rereadTerminal } from "./agy-terminal-view.adapter.ts";

/** AGY's own screen, on the terminal the pipe holds. Only the owner process may observe or change its preferences.
 * UI evidence and process I/O have one lifetime. No companion print owner or prompt replay. */
class InteractiveAgy implements OperationAdapter {
  readonly finished = Promise.withResolvers<void>();
  readonly ended = this.finished.promise;
  readonly options: Options;
  observe!: Observe;
  screen?: ReturnType<typeof NativeTerminal>;
  term: HeldTerminal | undefined;
  readonly state = createTranslatorAgyState(Bun.env.HOME);
  readonly childWire = new ChildWire();
  readonly queries: DirectQueries;

  readonly tools = new DirectTools();
  routes!: DirectHooks;
  listener?: ReturnType<typeof listenForHooks>;
  keyboard!: TerminalDelivery;
  // Keyboard mapping from the launch profile, never an inferred list of pending work.
  queueKey: "queue" | "send-immediately" | undefined = "queue";
  roster?: AgyRoster;
  opening: string | undefined;
  profile = "";
  // Point lookup from the native step to its Desktop reply address.
  readonly outputIds = new Map<number, string>();
  question: AskedQuestion | undefined;
  cursor = 0;
  /** How much of the answer being written was passed on. */
  live: Live | undefined;
  /** The mode Desktop was last told AGY is in. */
  mode = "";
  transcriptWatch: FsWatcher | undefined;
  debug = "";
  isQuotaShown = false;
  isStopped: boolean;
  isClosing: boolean;
  isDisconnected: boolean;
  isExiting: boolean;
  constructor(options: Options) {
    this.isExiting = false;
    this.isClosing = false;
    this.isStopped = false;
    this.isDisconnected = false;
    this.options = options;
    this.queries = new DirectQueries({
      ...options,
      state: this.state,
      children: processAgyChildren,
    });
  }
  bind(observe: Observe): void {
    this.observe = observe;
    this.routes = new DirectHooks(observe);
    this.keyboard = new TerminalDelivery({
      ...(this.options.ui && { ui: this.options.ui }),
      observe,
      put: (k: string): void => this.put(k),
      frame: (): string => required(this.screen).frame(),
      matches: (v: View): boolean => Boolean(v.model),
    });
  }
  writable(command: Command): Promise<void> | undefined {
    if (this.isStopped) {
      return;
    }
    if (!this.term || this.screen === undefined) {
      // What is sent before AGY is there waits in the binding for AGY's editor, as it would in any pipe.
      if (["open", "invalid", "decision", "cancel", "hostReply"].includes(command.kind)) {
        return;
      }
      return this.keyboard.waitForChange();
    }
    if (isBeingDrawn(this, command)) {
      return this.keyboard.waitForChange();
    }
    // The model line and input share only the physical keyboard. A live turn
    // or command does not own it. Keep the original request in the binding
    // while another write, draft, approval or partial redraw owns the editor.
    if (command.kind === "selectModel") {
      if (this.isClosing) {
        return;
      }
      if (this.keyboard.usesEditor() || !pickerEditor(this.screen.frame(), this.keyboard.ui)) {
        return this.keyboard.waitForChange();
      }
      // AGY ignores an Enter pressed too soon after another. The line waits out that gap, as every input does.
      return this.keyboard.spaced();
    }
    if (command.kind === "addFolder") {
      return this.keyboard.writable(command) ?? this.keyboard.spaced();
    }
    return this.keyboard.writable(command);
  }
  sendInput(command: Input): Dispatch {
    const typed = withTypedSkill(
      command,
      { cwd: this.routes.cwd, places: this.options.claude },
      this.options.log,
    );
    return this.keyboard.submit(
      withFiles(this.options.witness.dir, typed),
      this.routes.reviewPrompt(command.parts.join(""), () => this.isStopped),
      this.queueKey === "send-immediately",
    );
  }
  currentOwner(): string | undefined {
    return this.queries.identity?.conversation;
  }
  put(keys: string): void {
    if (!this.term || this.term.isClosed) {
      throw new Error("Unwritable terminal");
    }
    this.term.write(keys);
  }
  problem(id: string, reason: "io_error" | "uncertain" | "scope_mismatch" | "unavailable" | "busy"): void {
    this.observe({ kind: "unavailable", id, reason });
  }
  log(stage: string): void {
    if (this.debug !== stage) {
      this.debug = stage;
      this.options.log(`seatd-pipe: interactive ${stage}`);
    }
  }
  private disconnectKeyboard(): void {
    const { write } = this.keyboard;
    const awaitingReview = this.routes.awaiting.size > 0;
    this.routes.close();
    if (write?.stage === "review" && awaitingReview) {
      this.keyboard.release(write);
      this.observe({ kind: "unavailable", id: write.id, isInput: true, reason: "review_disconnected" });
    }
    this.keyboard.fail();
  }
  finish(): void {
    if (this.isStopped) {
      return;
    }
    this.isStopped = true;
    disconnectReplies(this);
    this.queries.identity = undefined;
    this.disconnectKeyboard();
    this.listener?.close();
    this.tools.close();
    this.transcriptWatch?.close();
    if (this.opening !== undefined && this.opening !== "") {
      this.problem(this.opening, "io_error");
    }
    withdrawQuestion(this);
    this.childWire.cursors.clear();
    this.queries.actions.launches.close();
    this.opening = undefined;
    this.term?.close();
    this.screen?.[Symbol.dispose]();
    this.finished.resolve();
  }
  redraw(bytes?: Uint8Array): void {
    redrawTerminal(this, bytes);
  }
  reread(): void {
    rereadTerminal(this);
  }
  dispatch(command: Command): Dispatch {
    return dispatchTerminal(this, command);
  }
  close(): void {
    if (this.isStopped) {
      return;
    }
    // The caller connection is gone. No callback can arrive on it. Release only this binding's routes. What AGY
    // still runs in the background goes on, unless the session was ended before.
    this.isDisconnected = !this.isClosing;
    this.isClosing = true;
    this.disconnectKeyboard();
    this.tools.close();
    this.reread();
    this.sendEof();
  }
  sendEof(): void {
    if (this.isExiting || this.isStopped) {
      return;
    }
    if (!this.term) {
      this.finish();
      return;
    }
    // Ctrl-D is EOF only at the empty editor. It must not edit a draft,
    // hit a permission/menu control, or discard background workers on a disconnect.
    const { ui } = this.keyboard;
    const frame = required(this.screen).frame();
    if (!this.keyboard.busy() && idle(frame, ui) && !(this.isDisconnected && hasWork(frame, ui))) {
      this.isExiting = true;
      this.put(ui.keys.eof);
    }
  }
}

export { InteractiveAgy };
