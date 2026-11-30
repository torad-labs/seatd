import type { Workspace, WorkspaceNode, WorkspacePane } from "@seatd/protocol/workspace.types";
import type { WebSession } from "../control/web-access.types.ts";
import { failureText } from "./browser-labels.policy.ts";
import { BrowserPane } from "./browser-pane.service.ts";
import { requiredElement } from "./browser-view.adapter.ts";
import {
  type BrowserWorkspaceSelection,
  workspaceMinimum,
  workspacePanes,
  workspaceWindow,
} from "./browser-workspace.policy.ts";

interface WorkspacePaneView {
  readonly pane: BrowserPane;
  readonly element: HTMLElement;
  readonly state: HTMLElement;
}

function createWorkspacePane(
  meta: WorkspacePane,
  options: {
    readonly session: WebSession;
    onFocus(paneId: string, shouldFocusTerminal: boolean): void;
    onState(pane: BrowserPane): void;
    onNotice(reason: string): void;
  },
): WorkspacePaneView {
  const element = document.createElement("section");
  element.dataset.pane = meta.id;
  element.dataset.seat = meta.seat;
  element.setAttribute("aria-label", `Pane ${meta.seat}`);
  const heading = document.createElement("div");
  heading.dataset.paneHeading = "";
  const focus = document.createElement("button");
  focus.type = "button";
  focus.textContent = meta.seat;
  focus.setAttribute("aria-label", `Focus pane ${meta.seat}`);
  focus.addEventListener("click", () => options.onFocus(meta.id, true));
  const state = document.createElement("span");
  state.dataset.paneState = "";
  state.textContent = "Connecting…";
  heading.append(focus, state);
  const scroll = document.createElement("div");
  scroll.dataset.paneScroll = "";
  const terminal = document.createElement("div");
  terminal.dataset.paneTerminal = "";
  scroll.append(terminal);
  element.append(heading, scroll);
  element.addEventListener("pointerdown", () => options.onFocus(meta.id, false), { capture: true });
  element.addEventListener("focusin", () => options.onFocus(meta.id, false));
  const pane = new BrowserPane({
    ...options,
    id: meta.id,
    seat: meta.seat,
    element: terminal,
    shouldResizeCanonical: false,
  });
  const reconnect = document.createElement("button");
  reconnect.type = "button";
  reconnect.textContent = "Reconnect";
  reconnect.dataset.paneReconnect = "";
  reconnect.hidden = true;
  reconnect.setAttribute("aria-label", `Reconnect pane ${meta.seat}`);
  reconnect.addEventListener("click", () => {
    void pane.connect().catch((error: unknown): void => {
      options.onNotice(`${meta.seat}: ${failureText(error)}`);
    });
  });
  heading.append(reconnect);
  return { pane, element, state };
}

function treeElement(root: WorkspaceNode, panes: ReadonlyMap<string, WorkspacePaneView>): HTMLElement {
  if (root.kind === "pane") {
    const pane = panes.get(root.id);
    if (pane === undefined) {
      throw new Error("A workspace pane has no terminal view.");
    }
    return pane.element;
  }
  const branch = document.createElement("div");
  branch.dataset.axis = root.axis;
  branch.dataset.split = root.id;
  const first = treeElement(root.first, panes);
  const second = treeElement(root.second, panes);
  const ratio: number = root.ratio;
  first.style.flex = `${ratio} 1 0`;
  second.style.flex = `${1 - root.ratio} 1 0`;
  const firstMinimum = workspaceMinimum(root.first);
  const secondMinimum = workspaceMinimum(root.second);
  first.style.minInlineSize = `${firstMinimum.width}px`;
  first.style.minBlockSize = `${firstMinimum.height}px`;
  second.style.minInlineSize = `${secondMinimum.width}px`;
  second.style.minBlockSize = `${secondMinimum.height}px`;
  branch.append(first, second);
  return branch;
}

function renderWorkspaceCanvas(
  root: WorkspaceNode,
  panes: ReadonlyMap<string, WorkspacePaneView>,
  options: { readonly focused: string | undefined; readonly isCompact: boolean },
): void {
  const canvas = requiredElement("pane-canvas");
  for (const entry of panes.values()) {
    entry.pane.terminal.invalidateGeometry();
  }
  if (options.isCompact) {
    const focused = panes.get(options.focused ?? "");
    canvas.replaceChildren();
    if (focused !== undefined) {
      focused.element.style.minInlineSize = "0";
      focused.element.style.minBlockSize = "0";
      focused.element.style.flex = "1";
      canvas.append(focused.element);
    }
  } else {
    canvas.replaceChildren(treeElement(root, panes));
  }
  for (const [id, entry] of panes) {
    const isVisible = !options.isCompact || id === options.focused;
    entry.pane.setVisible(isVisible);
    if (isVisible) {
      entry.pane.terminal.resize();
    }
  }
  requiredElement("pane-navigation").hidden = !options.isCompact;
}

function renderWorkspaceNavigation(
  workspace: Workspace,
  selection: BrowserWorkspaceSelection,
  options: { onWindow(id: string): void },
): void {
  const tabs = requiredElement("window-tabs");
  tabs.replaceChildren();
  for (const window of workspace.windows) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = window.name;
    button.setAttribute("role", "tab");
    button.id = `window-tab-${window.id}`;
    button.setAttribute("aria-controls", "pane-canvas");
    button.setAttribute("aria-selected", String(window.id === selection.windowId));
    button.tabIndex = -1;
    if (window.id === selection.windowId) {
      button.tabIndex = 0;
    }
    button.addEventListener("click", () => options.onWindow(window.id));
    tabs.append(button);
  }
  const window = workspaceWindow(workspace, selection.windowId);
  if (window !== undefined) {
    requiredElement("pane-canvas").setAttribute("aria-labelledby", `window-tab-${window.id}`);
  }
  const select = requiredElement<HTMLSelectElement>("pane-select");
  select.replaceChildren();
  if (window === undefined) {
    return;
  }
  for (const [position, pane] of workspacePanes(window.root).entries()) {
    select.add(new Option(`${position + 1} · ${pane.seat}`, pane.id));
  }
  select.value = selection.paneId ?? "";
}

function markWorkspaceFocus(panes: ReadonlyMap<string, WorkspacePaneView>, paneId: string | undefined): void {
  for (const [id, entry] of panes) {
    entry.element.dataset.focused = String(id === paneId);
  }
  requiredElement<HTMLSelectElement>("pane-select").value = paneId ?? "";
}

export {
  createWorkspacePane,
  markWorkspaceFocus,
  renderWorkspaceCanvas,
  renderWorkspaceNavigation,
  type WorkspacePaneView,
};
