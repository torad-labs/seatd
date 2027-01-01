import type { AgyRoster } from "../../acp/acp.types.ts";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { NativeTerminal } from "../../composition/platform.ts";
import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { ChildWire } from "./agy-direct-child.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { DirectQueries } from "./agy-direct-queries.adapter.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import type { View } from "./agy-editor.policy.ts";
import type { HeldTerminal } from "./agy-held-terminal.adapter.ts";
import type { Options } from "./agy-interactive.types.ts";
import { idle, pickerEditor } from "./agy-picker.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { dispatchTerminal } from "./agy-terminal-dispatch.adapter.ts";
import { withFiles } from "./agy-terminal-files.adapter.ts";
import { TerminalDelivery } from "./agy-terminal-input.service.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";
import { unaskedAnswer } from "./agy-terminal-leave.adapter.ts";
import type { FsWatcher, Live, PermissionReply } from "./agy-terminal-owner.types.ts";
import { disconnectReplies } from "./agy-terminal-transcript.adapter.ts";
import { redrawTerminal } from "./agy-terminal-view.adapter.ts";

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
  permission: PermissionReply | undefined;
  cursor = 0;
  /** The folders AGY was given for this chat. */
  readonly folders: string[] = [];
  /** How much of the answer being written was passed on. */
  live: Live | undefined;
  transcriptWatch?: FsWatcher;
  debug = "";
  isStopped: boolean;
  isClosing: boolean;
  isDisconnected: boolean;
  endRequest: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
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
    this.routes.unasked = (run: AgyHookRun): JsonRecord | undefined => unaskedAnswer(this, run);
    this.routes.tasks.witness = (task: string, call: string): boolean =>
      this.queries.actions.matches(task, call);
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
    return this.keyboard.submit(
      withFiles(this.options.witness.dir, command),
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
    if (this.endRequest) {
      clearTimeout(this.endRequest.timer);
      this.problem(this.endRequest.id, "uncertain");
      this.endRequest = undefined;
    }
    if (this.opening !== undefined && this.opening !== "") {
      this.problem(this.opening, "io_error");
    }
    if (this.permission?.reply) {
      this.observe({ kind: "withdrawn", id: this.permission.reply.id });
    }
    this.permission = undefined;
    this.childWire.cursors.clear();
    this.queries.actions.launches.close();
    this.opening = undefined;
    this.endRequest = undefined;
    this.term?.close();
    this.screen?.[Symbol.dispose]();
    this.finished.resolve();
  }
  redraw(bytes?: Uint8Array): void {
    redrawTerminal(this, bytes);
  }
  dispatch(command: Command): Dispatch {
    return dispatchTerminal(this, command);
  }
  close(): void {
    if (this.isStopped) {
      return;
    }
    // The caller connection, unlike an explicit end_session request, is
    // gone. No callback can arrive on it. Release only this binding's routes.
    this.isDisconnected = true;
    this.isClosing = true;
    this.disconnectKeyboard();
    this.tools.close();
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
    if (
      !this.keyboard.busy() &&
      idle(required(this.screen).frame(), this.keyboard.ui) &&
      (this.endRequest || !required(this.screen).frame().includes("task(s)"))
    ) {
      this.isExiting = true;
      this.put(this.keyboard.ui.keys.eof);
      if (this.endRequest) {
        const { timer, id } = this.endRequest;
        clearTimeout(timer);
        this.endRequest = undefined;
        this.observe({ kind: "ack", id, facts: { requested: true } });
      }
    }
  }
}

export { InteractiveAgy };
