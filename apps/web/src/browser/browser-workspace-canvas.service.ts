import type { Workspace } from "@seatd/protocol/workspace.types";
import { readActivity } from "./browser-history.service.ts";
import type { BrowserPane } from "./browser-pane.service.ts";
import type { BrowserSessionLifecycle } from "./browser-session-lifecycle.service.ts";
import { requiredElement } from "./browser-view.adapter.ts";
import {
  type BrowserWorkspaceSelection,
  reconcileWorkspaceSelection,
  workspaceMinimum,
  workspacePanes,
  workspaceWindow,
} from "./browser-workspace.policy.ts";
import type { BrowserWorkspaceTarget } from "./browser-workspace.types.ts";
import {
  createWorkspacePane,
  markWorkspaceFocus,
  renderWorkspaceCanvas,
  renderWorkspaceNavigation,
  type WorkspacePaneView,
} from "./browser-workspace-view.adapter.ts";

const COMPACT_WIDTH = 700;
interface CanvasOptions {
  readonly lifecycle: BrowserSessionLifecycle;
  onFocus(pane: BrowserPane | undefined): void;
}

export class BrowserWorkspaceCanvas {
  readonly #options: CanvasOptions;
  readonly #element = requiredElement("pane-canvas");
  readonly #panes = new Map<string, WorkspacePaneView>();
  readonly #windowFocus = new Map<string, string>();
  #workspace: Workspace | undefined;
  #selection: BrowserWorkspaceSelection = { windowId: undefined, paneId: undefined };
  #viewState = { isZoomed: false };
  #layoutKey = "";

  constructor(options: CanvasOptions) {
    this.#options = options;
    requiredElement<HTMLSelectElement>("pane-select").addEventListener("change", (event) => {
      if (event.currentTarget instanceof HTMLSelectElement) {
        this.focus(event.currentTarget.value, true);
      }
    });
    requiredElement("pane-previous").addEventListener("click", () => this.#cycle(-1));
    requiredElement("pane-next").addEventListener("click", () => this.#cycle(1));
    requiredElement("pane-zoom").addEventListener("click", () => {
      this.#viewState.isZoomed = !this.#viewState.isZoomed;
      const menu = requiredElement<HTMLDetailsElement>("pane-menu");
      menu.open = false;
      this.#layout();
      this.focused()?.terminal.focus();
    });
    requiredElement("window-tabs").addEventListener("keydown", (event: KeyboardEvent) =>
      this.#windowKey(event),
    );
    new ResizeObserver(() => this.#layout()).observe(this.#element);
  }

  focused(): BrowserPane | undefined {
    return this.#panes.get(this.#selection.paneId ?? "")?.pane;
  }
  target(): BrowserWorkspaceTarget {
    return {
      workspace: this.#workspace,
      windowId: this.#selection.windowId,
      paneId: this.#selection.paneId,
      seat: this.focused()?.seat,
    };
  }

  accept(workspace: Workspace): void {
    const before = this.#workspace;
    if (before?.id === workspace.id && before.revision > workspace.revision) {
      return;
    }
    if (before?.id === workspace.id && before.revision === workspace.revision && this.#panes.size > 0) {
      return;
    }
    this.#workspace = workspace;
    this.#selection = reconcileWorkspaceSelection(workspace, this.#selection);
    for (const id of this.#windowFocus.keys()) {
      if (!workspace.windows.some((window) => window.id === id)) {
        this.#windowFocus.delete(id);
      }
    }
    if (this.#selection.windowId !== undefined && this.#selection.paneId !== undefined) {
      this.#windowFocus.set(this.#selection.windowId, this.#selection.paneId);
    }
    this.#render();
  }

  #render(): void {
    const workspace = this.#workspace;
    const { session } = this.#options.lifecycle;
    if (workspace === undefined || session === undefined) {
      return;
    }
    const window = workspaceWindow(workspace, this.#selection.windowId);
    if (window === undefined) {
      return;
    }
    const desired = workspacePanes(window.root);
    const valid = workspace.windows.flatMap((entry) => workspacePanes(entry.root));
    for (const [id, entry] of this.#panes) {
      if (valid.some((pane) => pane.id === id && pane.seat === entry.pane.seat)) {
        entry.pane.setVisible(desired.some((pane) => pane.id === id));
      } else {
        entry.pane.dispose();
        this.#panes.delete(id);
      }
    }
    const created: BrowserPane[] = [];
    for (const meta of desired) {
      if (!this.#panes.has(meta.id)) {
        const entry = createWorkspacePane(meta, {
          session,
          onFocus: (id: string, shouldFocusTerminal: boolean): void => this.focus(id, shouldFocusTerminal),
          onState: (pane: BrowserPane): void => this.#paneState(pane),
          onNotice: (reason: string): void => this.#options.lifecycle.report(new Error(reason)),
        });
        this.#panes.set(meta.id, entry);
        created.push(entry.pane);
      }
    }
    renderWorkspaceNavigation(workspace, this.#selection, {
      onWindow: (id: string): void => this.#window(id),
    });
    this.#layout();
    markWorkspaceFocus(this.#panes, this.#selection.paneId);
    this.#options.onFocus(this.focused());
    for (const pane of created) {
      void pane.connect().catch((error: unknown): void => this.#options.lifecycle.report(error));
    }
  }

  #paneState(pane: BrowserPane): void {
    const entry = this.#panes.get(pane.id);
    if (entry === undefined || entry.pane !== pane) {
      return;
    }
    entry.state.textContent = pane.state;
    entry.state.title = pane.state;
    const reconnect = entry.element.querySelector<HTMLButtonElement>("[data-pane-reconnect]");
    if (reconnect !== null) {
      reconnect.hidden = pane.isAttached || pane.state === "Connecting…";
    }
    if (pane.id === this.#selection.paneId) {
      this.#options.onFocus(pane);
    }
  }

  #layout(): void {
    const workspace = this.#workspace;
    if (workspace === undefined) {
      return;
    }
    const window = workspaceWindow(workspace, this.#selection.windowId);
    if (window === undefined) {
      return;
    }
    const minimum = workspaceMinimum(window.root);
    const isCompact =
      this.#viewState.isZoomed ||
      innerWidth <= COMPACT_WIDTH ||
      this.#element.clientWidth < minimum.width ||
      this.#element.clientHeight < minimum.height;
    let paneKey = "";
    if (isCompact) {
      paneKey = this.#selection.paneId ?? "";
    }
    const key = `${workspace.revision}:${window.id}:${isCompact}:${paneKey}`;
    let label = "Zoom pane";
    if (this.#viewState.isZoomed) {
      label = "Exit zoom";
    }
    requiredElement("pane-zoom").textContent = label;
    requiredElement("pane-zoom").setAttribute("aria-pressed", String(this.#viewState.isZoomed));
    if (key === this.#layoutKey) {
      return;
    }
    this.#layoutKey = key;
    renderWorkspaceCanvas(window.root, this.#windowPanes(), { focused: this.#selection.paneId, isCompact });
  }

  focus(id: string, shouldFocusTerminal: boolean): void {
    if (!this.#windowPanes().has(id)) {
      return;
    }
    this.#selection = { ...this.#selection, paneId: id };
    if (this.#selection.windowId !== undefined) {
      this.#windowFocus.set(this.#selection.windowId, id);
    }
    this.#layout();
    markWorkspaceFocus(this.#panes, id);
    this.#options.onFocus(this.focused());
    if (shouldFocusTerminal) {
      this.focused()?.terminal.focus();
    }
  }

  #window(id: string): void {
    if (this.#workspace === undefined) {
      return;
    }
    this.#selection = reconcileWorkspaceSelection(this.#workspace, {
      windowId: id,
      paneId: this.#windowFocus.get(id),
    });
    this.#render();
    requiredElement("window-tabs").querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }

  #cycle(direction: number): void {
    const ids = [...this.#windowPanes().keys()];
    const index = ids.indexOf(this.#selection.paneId ?? "");
    const id = ids[(index + direction + ids.length) % ids.length];
    if (id !== undefined) {
      this.focus(id, true);
    }
  }

  #windowKey(event: KeyboardEvent): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    const windows = this.#workspace?.windows ?? [];
    const index = windows.findIndex((candidate) => candidate.id === this.#selection.windowId);
    let step = -1;
    if (event.key === "ArrowRight") {
      step = 1;
    }
    const window = windows[(index + step + windows.length) % windows.length];
    if (window !== undefined) {
      event.preventDefault();
      this.#window(window.id);
    }
  }

  async refreshActivity(): Promise<void> {
    const { catalog } = this.#options.lifecycle;
    if (catalog === undefined) {
      return;
    }
    await Promise.all(
      [...this.#windowPanes().values()].map(async (entry: WorkspacePaneView): Promise<void> => {
        const activity = await readActivity(catalog, entry.pane.seat);
        if (this.#panes.get(entry.pane.id) === entry && catalog === this.#options.lifecycle.catalog) {
          entry.state.textContent = entry.pane.state;
          if (entry.pane.isAttached || activity === "dead") {
            entry.state.textContent = activity ?? "Seat unavailable";
          }
        }
      }),
    );
  }

  disconnect(): void {
    for (const entry of this.#panes.values()) {
      entry.pane.dispose();
    }
    this.#panes.clear();
    this.#element.replaceChildren();
    this.#layoutKey = "";
  }

  clear(): void {
    this.disconnect();
    requiredElement("window-tabs").replaceChildren();
    requiredElement("pane-select").replaceChildren();
    requiredElement("pane-navigation").hidden = true;
    this.#element.removeAttribute("aria-labelledby");
    this.#workspace = undefined;
    this.#selection = { windowId: undefined, paneId: undefined };
    this.#viewState = { isZoomed: false };
    this.#windowFocus.clear();
  }

  #windowPanes(): ReadonlyMap<string, WorkspacePaneView> {
    if (this.#workspace === undefined) {
      return new Map();
    }
    const window = workspaceWindow(this.#workspace, this.#selection.windowId);
    if (window === undefined) {
      return new Map();
    }
    const ids = new Set(workspacePanes(window.root).map((pane) => pane.id));
    return new Map([...this.#panes].filter(([id]) => ids.has(id)));
  }
}
