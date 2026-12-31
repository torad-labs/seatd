import type { AgyRoster } from "../../acp/acp.types.ts";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import type { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import { ownerEntries, watchFolder } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import type { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { NativeTerminal } from "../../composition/platform.ts";
import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { ChildWire } from "./agy-direct-child.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { DirectQueries } from "./agy-direct-queries.adapter.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import type { View } from "./agy-editor.policy.ts";
import type { Options } from "./agy-interactive.types.ts";
import { idle, pickerEditor } from "./agy-picker.policy.ts";
import { dispatchTerminal } from "./agy-terminal-dispatch.adapter.ts";
import { TerminalDelivery } from "./agy-terminal-input.service.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";
import type { Address, FsWatcher, PermissionReply } from "./agy-terminal-owner.types.ts";
import { disconnectReplies } from "./agy-terminal-transcript.adapter.ts";
import { redrawTerminal } from "./agy-terminal-view.adapter.ts";

const UUID = /^[0-9a-f-]{36}$/u;

const DISCOVERY_BUDGET = 10_000;

/** Linux Desktop PTY. Only the owner process may observe or change its preferences.
 * UI evidence and process I/O have one lifetime. No companion print owner or prompt replay. */
class InteractiveAgy implements OperationAdapter {
  readonly finished = Promise.withResolvers<void>();
  readonly ended = this.finished.promise;
  readonly options: Options;
  observe!: Observe;
  screen?: ReturnType<typeof NativeTerminal>;
  term: Bun.Terminal | undefined;
  readonly state = createTranslatorAgyState(Bun.env.HOME);
  readonly childWire = new ChildWire();
  readonly queries: DirectQueries;
  catalog?: TerminalCatalog;

  readonly tools = new DirectTools();
  routes!: DirectHooks;
  listener?: ReturnType<typeof listenForHooks>;
  keyboard!: TerminalDelivery;
  // Keyboard mapping from the launch profile, never an inferred list of pending work.
  queueKey: "queue" | "send-immediately" | undefined = "queue";
  roster?: AgyRoster;
  opening: string | undefined;
  listWatch: FsWatcher | undefined;
  listBudget: ReturnType<typeof setTimeout> | undefined;
  hasPendingLists: boolean;
  releaseLists(): void {
    this.tools.endRegistration();
    this.listWatch?.close();
    this.listWatch = undefined;
    if (this.listBudget !== undefined) {
      clearTimeout(this.listBudget);
    }
    this.listBudget = undefined;
    this.hasPendingLists = false;
  }
  startupCatalog(): void {
    if (!(this.catalog && this.tools.awaitingLists())) {
      return;
    }
    this.hasPendingLists = true;
    const refresh = (): void => {
      if (!this.hasPendingLists || this.isStopped || !this.catalog || this.tools.awaitingLists()) {
        return;
      }
      const visible = this.catalog.rows(this.tools.lazyServers(), (name) => this.tools.catalogName(name));
      if (visible.some((row) => row.status !== "connected")) {
        return;
      }
      this.releaseLists();
      this.redraw();
    };
    this.refreshLists = refresh;
    this.listWatch = watchFolder(this.catalog.path, refresh);
    // The installed SDK allows 60s for initialize. Leave unavailable servers
    // pending if plugin startup stalls. Expiration never means connected.
    this.listBudget = setTimeout(() => {
      this.log("initial MCP discovery unresolved; reporting actual server status");
      this.releaseLists();
      this.redraw();
    }, DISCOVERY_BUDGET);
  }
  refreshLists: () => void;
  profile = "";
  initial = new Set<string>();
  address: Address | undefined;
  // Point lookup from the native step to its Desktop reply address.
  readonly outputIds = new Map<number, string>();
  permission: PermissionReply | undefined;
  watcher?: FsWatcher;
  cursor = 0;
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
    this.hasPendingLists = false;
    this.isDisconnected = false;
    this.refreshLists = (): void => undefined;
    this.options = options;
    this.queries = new DirectQueries({
      ...options,
      state: this.state,
      children: processAgyChildren,
      opening: {
        conversation: options.launch.resume,
        model: options.model,
        effort: options.effort,
        folders: options.launch.addDirs,
      },
    });
  }
  bind(observe: Observe): void {
    this.observe = observe;
    this.routes = new DirectHooks(observe);
    this.routes.tasks.witness = (task: string, call: string): boolean =>
      this.queries.actions?.matches(task, call) === true;
    this.keyboard = new TerminalDelivery({
      ...(this.options.ui && { ui: this.options.ui }),
      observe,
      put: (k: string): void => this.put(k),
      frame: (): string => required(this.screen).frame(),
      matches: (v: View): boolean => !this.address && Boolean(v.model),
    });
  }
  writable(command: Command): Promise<void> | undefined {
    if (this.isStopped || !this.term || this.screen === undefined) {
      return;
    }
    // The selector and input share only the physical keyboard. A live turn
    // or command does not own it. Keep the original request in the binding
    // while another write, draft, approval or partial redraw owns the editor.
    if (command.kind === "selectModel") {
      if (this.isClosing) {
        return;
      }
      if (
        this.address ||
        this.keyboard.usesEditor() ||
        !pickerEditor(this.screen.frame(), this.keyboard.ui)
      ) {
        return this.keyboard.waitForChange();
      }
      return;
    }
    if (this.address && ["submit", "steer", "defer", "withdraw", "queueUpdate"].includes(command.kind)) {
      return this.keyboard.waitForChange();
    }
    if (["defer", "steer", "submit", "withdraw", "queueUpdate"].includes(command.kind)) {
      return this.keyboard.writable(command);
    }
  }
  sendInput(command: Input): Dispatch {
    return this.keyboard.submit(
      command,
      this.routes.reviewPrompt(command.parts.join(""), () => this.isStopped),
      this.queueKey === "send-immediately",
    );
  }
  currentOwner(): string | undefined {
    if (this.options.standard) {
      return this.queries.identity?.conversation;
    }
    const fresh = ownerEntries(this.profile).filter((name) => !this.initial.has(name) && UUID.test(name));
    if (fresh.length === 1) {
      return fresh[0];
    }
    return undefined;
  }
  put(keys: string): void {
    if (!this.term || this.term.closed) {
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
    this.releaseLists();
    disconnectReplies(this);
    this.queries.identity = undefined;
    this.disconnectKeyboard();
    this.listener?.close();
    this.tools.close();
    this.catalog?.close();
    this.watcher?.close();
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
    if (this.address) {
      clearTimeout(this.address.deadline);
      this.problem(this.address.id, "uncertain");
      this.address = undefined;
    }
    this.childWire.cursors.clear();
    this.queries.actions?.launches.close();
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
      !(this.address || this.keyboard.busy()) &&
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
