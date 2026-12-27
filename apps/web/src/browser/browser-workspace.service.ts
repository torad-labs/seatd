import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { readWorkspaceListResult, readWorkspaceResult } from "@seatd/protocol/verb-workspace";
import type { WorkspaceSummary } from "@seatd/protocol/workspace.types";
import type { BrowserNavigation } from "./browser-navigation.policy.ts";
import type { BrowserPane } from "./browser-pane.service.ts";
import type { BrowserSessionLifecycle } from "./browser-session-lifecycle.service.ts";
import { requiredElement } from "./browser-view.adapter.ts";
import type { BrowserWorkspaceOutcome, BrowserWorkspaceTarget } from "./browser-workspace.types.ts";
import { BrowserWorkspaceCanvas } from "./browser-workspace-canvas.service.ts";
import { BrowserWorkspaceEditor } from "./browser-workspace-editor.adapter.ts";

const PREFERENCE_KEY = "seatd-workspace";
function hasWorkspaceSupport(hello: JsonValue): boolean {
  return (
    isJsonObjectValue(hello) && Array.isArray(hello.capabilities) && hello.capabilities.includes("workspaces")
  );
}
interface WorkspaceOptions {
  readonly lifecycle: BrowserSessionLifecycle;
  readonly initialTarget: BrowserNavigation;
  seats(): readonly SeatRow[];
  onSeat(seat: string): void;
  onFocus(pane: BrowserPane | undefined): void;
  onModeChange(isWorkspace: boolean): void;
  onRefresh(): void;
}
function preferredWorkspace(): string | undefined {
  try {
    return sessionStorage.getItem(PREFERENCE_KEY) ?? undefined;
  } catch (error: unknown) {
    if (error instanceof DOMException) {
      return undefined;
    }
    throw error;
  }
}
function rememberWorkspace(id: string | undefined): void {
  try {
    if (id === undefined) {
      sessionStorage.removeItem(PREFERENCE_KEY);
    } else {
      sessionStorage.setItem(PREFERENCE_KEY, id);
    }
  } catch (error: unknown) {
    if (error instanceof DOMException) {
      /* Selection remains local when browser storage is unavailable. */
      return;
    }
    throw error;
  }
}

/** Durable layout is shared; selection and terminal observers belong to this viewer. */
export class BrowserWorkspaces {
  readonly #options: WorkspaceOptions;
  readonly #editor: BrowserWorkspaceEditor;
  readonly #canvas: BrowserWorkspaceCanvas;
  readonly #select = requiredElement<HTMLSelectElement>("workspace-select");
  #selectedId: string | undefined;
  #listKey = "";

  constructor(options: WorkspaceOptions) {
    this.#options = options;
    if (options.initialTarget.kind === "workspace") {
      this.#selectedId = options.initialTarget.workspaceId;
    } else if (options.initialTarget.kind === "default") {
      this.#selectedId = preferredWorkspace();
    }
    this.#canvas = new BrowserWorkspaceCanvas(options);
    this.#editor = new BrowserWorkspaceEditor({
      lifecycle: options.lifecycle,
      seats: options.seats,
      onSeat: options.onSeat,
      target: (): BrowserWorkspaceTarget => this.#canvas.target(),
      onResult: (outcome: BrowserWorkspaceOutcome, target: BrowserWorkspaceTarget): void =>
        this.#outcome(outcome, target),
      onRefresh: options.onRefresh,
    });
    this.#select.addEventListener("change", () => {
      this.#choose(this.#select.value || undefined);
      options.onRefresh();
    });
  }

  get isSelected(): boolean {
    return this.#selectedId !== undefined;
  }
  focused(): BrowserPane | undefined {
    return this.#canvas.focused();
  }

  #choose(id: string | undefined, options = { shouldNotify: true }): void {
    this.#canvas.clear();
    this.#selectedId = id;
    rememberWorkspace(id);
    this.#select.value = id ?? "";
    this.#showMode();
    if (options.shouldNotify) {
      this.#options.onModeChange(this.isSelected);
    }
  }

  leave(): void {
    this.#choose(undefined, { shouldNotify: false });
  }

  #showMode(): void {
    requiredElement("terminal-scroll").hidden = this.isSelected;
    requiredElement("pane-canvas").hidden = !this.isSelected;
    requiredElement("window-bar").hidden = this.#canvas.target().workspace === undefined;
    requiredElement("pane-menu").hidden = this.#canvas.target().workspace === undefined;
    if (!this.isSelected) {
      requiredElement("pane-navigation").hidden = true;
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-needs-workspace]")) {
      button.disabled = this.#canvas.target().workspace === undefined;
    }
  }

  async refresh(): Promise<void> {
    const { catalog } = this.#options.lifecycle;
    if (catalog === undefined) {
      return;
    }
    const hello = await catalog.ready;
    if (!hasWorkspaceSupport(hello)) {
      this.#select.disabled = true;
      requiredElement("workspace-menu").hidden = true;
      if (this.isSelected) {
        this.#unavailable(
          "This server cannot open the requested workspace. Choose a seat or change the URL.",
        );
      }
      return;
    }
    this.#select.disabled = false;
    requiredElement("workspace-menu").hidden = false;
    const list = readWorkspaceListResult(await catalog.call("workspaceList"));
    if (catalog !== this.#options.lifecycle.catalog) {
      return;
    }
    if (!list.ok) {
      throw new Error("Cannot read workspaces. Reconnect to try again.");
    }
    this.#showList(list.value.workspaces);
    const selected = this.#selectedId;
    if (selected === undefined) {
      return;
    }
    const result = readWorkspaceResult(await catalog.call("workspaceGet", { workspaceId: selected }));
    if (catalog !== this.#options.lifecycle.catalog || this.#selectedId !== selected) {
      return;
    }
    if (!result.ok) {
      this.#unavailable("Cannot read this workspace. Choose another workspace or reconnect.");
    }
    this.#canvas.accept(result.value.workspace);
    this.#showMode();
    await this.#canvas.refreshActivity();
  }

  #showList(workspaces: readonly WorkspaceSummary[]): void {
    const listKey = JSON.stringify(workspaces);
    if (listKey !== this.#listKey) {
      this.#listKey = listKey;
      this.#select.replaceChildren(new Option("Single seat", ""));
      for (const workspace of workspaces) {
        this.#select.add(new Option(workspace.name, workspace.id));
      }
    }
    if (
      this.#selectedId !== undefined &&
      !workspaces.some((workspace) => workspace.id === this.#selectedId)
    ) {
      if (![...this.#select.options].some((option) => option.value === this.#selectedId)) {
        this.#select.add(new Option("Unavailable workspace", this.#selectedId));
      }
      this.#select.value = this.#selectedId;
      this.#unavailable(
        "The requested workspace is unavailable. Choose a workspace or seat, or change the URL.",
      );
    }
    this.#select.value = this.#selectedId ?? "";
  }

  #outcome(outcome: BrowserWorkspaceOutcome, target: BrowserWorkspaceTarget): void {
    if (outcome.isDeleted === true && this.#selectedId === target.workspace?.id) {
      this.#canvas.clear();
      this.#options.onFocus(undefined);
      this.#showMode();
    }
    if (outcome.workspace !== undefined) {
      if (target.workspace === undefined) {
        this.#choose(outcome.workspace.id);
      }
      if (outcome.workspace.id === this.#selectedId) {
        this.#canvas.accept(outcome.workspace);
        this.#showMode();
      }
    }
  }

  #unavailable(reason: string): never {
    this.#canvas.clear();
    this.#options.onFocus(undefined);
    this.#showMode();
    requiredElement("pane-canvas").textContent = reason;
    throw new Error(reason);
  }

  disconnect(): void {
    this.#editor.disconnect();
    this.#canvas.disconnect();
  }
}
