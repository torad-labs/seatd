import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Workspace, WorkspaceEdit } from "@seatd/protocol/workspace.types";
import type { TerminalDimensions } from "../adapters/tty/tty.adapter.ts";
import { detailOf } from "../session/attach-end.policy.ts";
import { restoreTerminal } from "../session/attach-session.service.ts";
import { HELD_INPUT_WAIT_MS } from "./workspace-held-input.policy.ts";
import { WorkspaceInput } from "./workspace-input.policy.ts";
import type { WorkspaceInputSnapshot, WorkspaceInputTarget } from "./workspace-input.types.ts";
import { editWorkspace } from "./workspace-operations.service.ts";
import { paintWorkspace } from "./workspace-paint.service.ts";
import { WorkspacePrompts } from "./workspace-prompts.service.ts";
import { isDeletedWorkspace, refreshWorkspace } from "./workspace-refresh.service.ts";
import type { WorkspaceSessionOptions, WorkspaceSessionState } from "./workspace-session.types.ts";
import {
  navigateWorkspace,
  reconcileSelection,
  type WorkspaceSelection,
  workspaceTerminalSize,
} from "./workspace-view.policy.ts";
import { WorkspaceViews } from "./workspace-views.service.ts";
import { WorkspaceWrites } from "./workspace-writes.service.ts";

const CSI = "\u001b[";
const ENTER_WORKSPACE = `${CSI}?1049h${CSI}2J`;
/** A viewer owns selection, geometry, stream lifetimes and all physical output. */
class WorkspaceSession {
  private readonly options: WorkspaceSessionOptions;
  private workspace: Workspace;
  private selection: WorkspaceSelection;
  private size: TerminalDimensions = { cols: 80, rows: 24 };
  private readonly views: WorkspaceViews;
  private readonly input: WorkspaceInput;
  private inputFocus: WorkspaceInputTarget | undefined;
  private paintQueue: Promise<void> = Promise.resolve();
  private readonly writes: WorkspaceWrites;
  private notice = "";
  private readonly prompts: WorkspacePrompts;
  private client: SeatdClient;
  private readonly ending = Promise.withResolvers<void>();
  private inputTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly state: WorkspaceSessionState = { hasEnded: false, isHelp: false, isRefreshing: false };
  private readonly disposers: Array<() => void> = [];
  constructor(options: WorkspaceSessionOptions) {
    this.options = options;
    this.views = new WorkspaceViews({
      ...options,
      client: (): SeatdClient => this.client,
      changed: (): Promise<void> => this.redraw(),
      failed: (error: unknown): void => this.noteError(error),
    });
    this.writes = new WorkspaceWrites({
      state: this.state,
      views: this.views,
      isReadOnly: options.isReadOnly,
      failed: (error: unknown): Promise<void> => this.failed(error),
    });
    this.client = options.client;
    this.prompts = new WorkspacePrompts({
      environment: options.environment,
      workspace: (): Workspace => this.workspace,
      selection: (): WorkspaceSelection => this.selection,
      client: (): SeatdClient => this.client,
      mutate: (edit: WorkspaceEdit, workspace: Workspace): Promise<void> => this.mutate(edit, workspace),
      changed: (): Promise<void> => this.redraw(),
      failed: (error: unknown): Promise<void> => this.failed(error),
      typed: (bytes: Uint8Array): void => this.accept(bytes),
    });
    this.workspace = options.workspace;
    this.selection = reconcileSelection(this.workspace, options);
    this.input = new WorkspaceInput({
      prefix: options.prefix,
      snapshot: (): WorkspaceInputSnapshot => ({
        focused: this.inputFocus,
        panes: [...this.views.items.values()].map((view) => view.target()),
      }),
      send: (target: WorkspaceInputTarget | undefined, bytes: Uint8Array): void =>
        this.writes.send(target, bytes),
      focus: (paneId: string): void => {
        if (this.selection.paneId !== paneId) {
          this.select({ ...this.selection, paneId });
        }
      },
      action: (key: string): "capture" | "continue" => this.handleAction(key),
    });
  }
  async run(): Promise<void> {
    const { tty } = this.options;
    try {
      this.size = workspaceTerminalSize(await tty.getDimensions());
      const onNoteError = (error: unknown): void => this.noteError(error);
      this.disposers.push(
        tty.onInput((bytes) => this.accept(bytes)),
        tty.onResize(() => void this.resize().catch(onNoteError)),
        tty.onDetachSignal(() => this.finish()),
      );
      tty.enterRawMode();
      tty.writeSegment(ENTER_WORKSPACE);
      this.reconcileViews();
      await this.redraw();
      this.views.activity.start(this.client, () => this.refresh().catch(onNoteError));
      await this.ending.promise;
    } finally {
      this.state.hasEnded = true;
      clearTimeout(this.inputTimer);
      for (const dispose of this.disposers.splice(0)) {
        dispose();
      }
      this.views[Symbol.dispose]();
      this.client.close();
      await this.paintQueue;
      tty.exitRawMode();
      await restoreTerminal(tty);
    }
  }
  private async resize(): Promise<void> {
    this.size = workspaceTerminalSize(await this.options.tty.getDimensions());
    if (this.state.hasEnded) {
      return;
    }
    this.reconcileViews();
    await this.redraw();
  }
  private reconcileViews(): void {
    this.selection = reconcileSelection(this.workspace, this.selection);
    this.views.reconcile({ workspace: this.workspace, selection: this.selection, size: this.size });
  }
  private select(selection: WorkspaceSelection): void {
    this.selection = selection;
    this.reconcileViews();
    this.inputFocus = this.views.items.get(selection.paneId)?.target();
    void this.redraw().catch((error: unknown): void => this.failRedraw(error));
  }
  private noteError(error: unknown): void {
    this.notice = detailOf(error);
  }
  private failRedraw(error: unknown): void {
    this.notice = detailOf(error);
    this.finish();
  }
  private redraw(): Promise<void> {
    const { generation } = this.views;
    this.paintQueue = this.paintQueue
      .then(async () => {
        if (this.state.hasEnded || generation !== this.views.generation) {
          return;
        }
        await paintWorkspace({
          ...this.options,
          size: this.size,
          workspace: this.workspace,
          selection: this.selection,
          geometry: this.views.geometry,
          views: this.views.items,
          notice: this.notice,
          prompt: this.prompts.text,
          isHelp: this.state.isHelp,
        });
        // A resize/focus change while the terminal was draining invalidates every old receipt.
        if (!this.state.hasEnded && generation === this.views.generation) {
          this.inputFocus = this.views.items.get(this.selection.paneId)?.target();
        }
        if (generation !== this.views.generation) {
          for (const view of this.views.items.values()) {
            view.isReady = false;
          }
        }
      })
      .catch((error: unknown) => this.failRedraw(error));
    return this.paintQueue;
  }
  private accept(bytes: Uint8Array): void {
    if (this.state.hasEnded) {
      return;
    }
    clearTimeout(this.inputTimer);
    this.inputTimer = setTimeout(() => {
      this.prompts.flush();
      this.input.flush();
    }, HELD_INPUT_WAIT_MS);
    const released = this.prompts.accept(bytes);
    if (released.length === 0) {
      return;
    }
    if (this.state.isHelp) {
      this.state.isHelp = false;
      void this.redraw().catch((error: unknown): void => this.failRedraw(error));
      return;
    }
    const rest = this.input.accept(released);
    if (rest.length > 0) {
      this.accept(rest);
    }
  }
  private async mutate(edit: WorkspaceEdit, workspace = this.workspace): Promise<void> {
    const changed = await editWorkspace({ client: this.client, workspace, edit });
    if (this.state.hasEnded) {
      return;
    }
    if (changed.revision > this.workspace.revision) {
      this.workspace = changed;
      this.reconcileViews();
    }
    this.notice = "";
    await this.redraw();
  }
  private handleAction(key: string): "capture" | "continue" {
    if (this.state.hasEnded) {
      return "capture";
    }
    const selection = navigateWorkspace({
      selection: this.selection,
      workspace: this.workspace,
      geometry: this.views.geometry,
      key,
    });
    if (selection === undefined) {
      void this.action(key).catch((error: unknown) => this.failed(error));
    } else {
      this.select(selection);
    }
    if (key === "d" || this.state.isHelp || this.prompts.text !== undefined) {
      return "capture";
    }
    return "continue";
  }
  private async action(key: string): Promise<void> {
    if (this.state.hasEnded) {
      return;
    }
    this.notice = "";
    if (key === "d") {
      await this.writes.drained();
      this.finish();
      return;
    }
    if (key === "?") {
      this.state.isHelp = true;
    } else if (this.options.isReadOnly) {
      this.notice = "Watch is read-only. Navigation and zoom remain available.";
    } else {
      await this.prompts.action(key);
    }
    this.reconcileViews();
    await this.redraw();
  }
  private async refresh(): Promise<void> {
    if (this.state.isRefreshing || this.state.hasEnded) {
      return;
    }
    this.state.isRefreshing = true;
    try {
      const result = await refreshWorkspace({
        client: this.client,
        workspaceId: this.workspace.id,
        views: this.views,
        state: this.state,
        open: this.options.open,
        connected: (client: SeatdClient): void => {
          this.client = client;
        },
      });
      if (result === undefined) {
        return;
      }
      if (!result.ok) {
        this.notice = result.error.reason;
        if (isDeletedWorkspace(result.error)) {
          this.options.tty.writeNotice(this.notice);
          this.finish();
          return;
        }
        await this.redraw();
        return;
      }
      if (result.value.revision > this.workspace.revision) {
        this.workspace = result.value;
        this.reconcileViews();
      }
      await this.redraw();
    } catch (error) {
      this.notice = detailOf(error);
      await this.redraw();
    } finally {
      this.state.isRefreshing = false;
    }
  }
  private async failed(error: unknown): Promise<void> {
    this.notice = `${detailOf(error)}. Refresh and repeat the action.`;
    await this.refresh();
    await this.redraw();
  }
  private finish(): void {
    this.state.hasEnded = true;
    this.inputFocus = undefined;
    this.views[Symbol.dispose]();
    this.ending.resolve();
  }
}
export function runWorkspaceSession(options: WorkspaceSessionOptions): Promise<void> {
  return new WorkspaceSession(options).run();
}
