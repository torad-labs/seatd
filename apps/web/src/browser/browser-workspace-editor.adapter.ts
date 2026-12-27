import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { failureText } from "./browser-labels.policy.ts";
import {
  appendProgramFields,
  formText,
  offerLaunchLookup,
  programField,
  readProgramLaunch,
} from "./browser-program-form.adapter.ts";
import type { BrowserSessionLifecycle } from "./browser-session-lifecycle.service.ts";
import { requiredElement } from "./browser-view.adapter.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";
import { workspaceWindow } from "./browser-workspace.policy.ts";
import type {
  BrowserWorkspaceAction,
  BrowserWorkspaceOutcome,
  BrowserWorkspaceSubmission,
  BrowserWorkspaceTarget,
} from "./browser-workspace.types.ts";
import { performWorkspaceAction } from "./browser-workspace-operations.service.ts";

const ACTION_LABELS: Readonly<Record<BrowserWorkspaceAction, string>> = {
  create: "New workspace",
  renameWorkspace: "Rename workspace",
  newWindow: "New window",
  renameWindow: "Rename window",
  closeWindow: "Close window",
  splitRight: "Split right",
  splitBelow: "Split below",
  resizePane: "Resize pane",
  closePane: "Remove pane",
  saveLayout: "Save layout",
  restoreLayout: "Restore layout",
  deleteLayout: "Delete saved layout",
  deleteWorkspace: "Delete workspace",
  stopProgram: "Stop program",
};
const PROGRAM_ACTIONS = new Set<BrowserWorkspaceAction>(["create", "newWindow", "splitRight", "splitBelow"]);
const NAME_ACTIONS = new Set<BrowserWorkspaceAction>([
  "create",
  "newWindow",
  "renameWorkspace",
  "renameWindow",
  "saveLayout",
]);
const PERCENT_SCALE = 100;

function isWorkspaceAction(value: string): value is BrowserWorkspaceAction {
  return Object.hasOwn(ACTION_LABELS, value);
}

interface EditorOptions {
  readonly lifecycle: BrowserSessionLifecycle;
  onSeat(seat: string): void;
  target(): BrowserWorkspaceTarget;
  seats(): readonly SeatRow[];
  onResult(outcome: BrowserWorkspaceOutcome, target: BrowserWorkspaceTarget): void;
  onRefresh(): void;
}
interface EditorAction {
  readonly action: BrowserWorkspaceAction;
  readonly target: BrowserWorkspaceTarget;
  readonly catalog: BrowserWire;
}

function initialName(action: BrowserWorkspaceAction, target: BrowserWorkspaceTarget): string {
  if (action === "renameWorkspace") {
    return target.workspace?.name ?? "";
  }
  if (action === "renameWindow" && target.workspace !== undefined) {
    return workspaceWindow(target.workspace, target.windowId)?.name ?? "";
  }
  return "";
}

function actionNote(action: BrowserWorkspaceAction, target: BrowserWorkspaceTarget): string {
  if (action === "closePane" || action === "closeWindow" || action === "deleteWorkspace") {
    return "Remove this view. Its programs keep running and remain available in Seats.";
  }
  if (action === "stopProgram") {
    return `Stop ${target.seat ?? "this program"} in every viewer. Removing a pane alone keeps its program running.`;
  }
  if (action === "restoreLayout") {
    return "Restore the saved windows and panes. No programs are started or stopped.";
  }
  return "Changes apply to the workspace. Each viewer keeps its own focus.";
}

function appendActionFields(
  action: BrowserWorkspaceAction,
  target: BrowserWorkspaceTarget,
  parent: HTMLElement,
): void {
  if (NAME_ACTIONS.has(action)) {
    parent.append(programField("Name", { name: "name", value: initialName(action, target) }));
  }
  if (action === "restoreLayout" || action === "deleteLayout") {
    const label = document.createElement("label");
    label.append("Saved layout");
    const select = document.createElement("select");
    select.name = "name";
    select.setAttribute("aria-label", "Saved layout");
    for (const layout of target.workspace?.layouts ?? []) {
      select.add(new Option(layout.name, layout.name));
    }
    label.append(select);
    parent.append(label);
  }
  if (action === "resizePane") {
    const field = programField("First side of the split (%)", { name: "ratio", value: "50" });
    const input = field.querySelector("input");
    if (input !== null) {
      input.type = "number";
      input.min = "10";
      input.max = "90";
      input.step = "1";
    }
    parent.append(field);
  }
}

/** A form retains the exact workspace revision, pane and seat that opened it. */
export class BrowserWorkspaceEditor {
  readonly #options: EditorOptions;
  readonly #dialog = requiredElement<HTMLDialogElement>("workspace-dialog");
  readonly #form = requiredElement<HTMLFormElement>("workspace-form");
  readonly #fields = requiredElement("workspace-fields");
  readonly #state = requiredElement("workspace-form-state");
  readonly #submit = requiredElement<HTMLButtonElement>("workspace-submit");
  #current: EditorAction | undefined;
  #returnFocus: HTMLElement | undefined;

  constructor(options: EditorOptions) {
    this.#options = options;
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-workspace-action]")) {
      const action = button.dataset.workspaceAction;
      if (action !== undefined && isWorkspaceAction(action)) {
        button.addEventListener("click", () => this.#open(action, button));
      }
    }
    requiredElement("workspace-dialog-close").addEventListener("click", () => this.#dialog.close());
    this.#dialog.addEventListener("close", () => {
      if (!this.#dialog.open) {
        this.#current = undefined;
        if (this.#options.lifecycle.catalog !== undefined) {
          const target = this.#returnFocus;
          if (target !== undefined && target.getClientRects().length > 0) {
            target.focus();
          } else {
            requiredElement("workspace-select").focus();
          }
        }
      }
    });
    this.#form.addEventListener("submit", (event) => {
      event.preventDefault();
      options.lifecycle.run(() => this.#apply());
    });
  }

  #open(action: BrowserWorkspaceAction, button: HTMLElement): void {
    const { catalog, session } = this.#options.lifecycle;
    if (catalog === undefined || session?.mode !== "control") {
      return;
    }
    const target = this.#options.target();
    if (action !== "create" && target.workspace === undefined) {
      return;
    }
    this.#current = { action, target, catalog };
    this.#returnFocus = button.closest("details")?.querySelector("summary") ?? button;
    requiredElement("workspace-dialog-title").textContent = ACTION_LABELS[action];
    this.#submit.textContent = ACTION_LABELS[action];
    this.#submit.disabled = false;
    this.#state.textContent = actionNote(action, target);
    this.#fields.replaceChildren();
    appendActionFields(action, target, this.#fields);
    if (PROGRAM_ACTIONS.has(action)) {
      appendProgramFields(this.#fields, {
        seats: this.#options.seats().map((seat) => seat.seat),
        selected: target.seat,
      });
    }
    for (const menu of document.querySelectorAll<HTMLDetailsElement>(".context-menu")) {
      menu.open = false;
    }
    this.#dialog.showModal();
  }

  #submission(): BrowserWorkspaceSubmission {
    const fields = new FormData(this.#form);
    const launch = readProgramLaunch(fields);
    let seat = formText(fields, "existing-seat");
    if (launch !== undefined) {
      seat = formText(fields, "program-seat");
    }
    return {
      name: formText(fields, "name"),
      seat,
      ratio: Number(formText(fields, "ratio")) / PERCENT_SCALE,
      launch,
    };
  }

  async #apply(): Promise<void> {
    if (this.#submit.disabled) {
      return;
    }
    const current = this.#current;
    if (
      current === undefined ||
      current.catalog !== this.#options.lifecycle.catalog ||
      this.#options.lifecycle.session?.mode !== "control"
    ) {
      return;
    }
    let submission: BrowserWorkspaceSubmission;
    try {
      submission = this.#submission();
    } catch (error) {
      // No request has left the form. Keep the exact revision and all editable fields.
      this.#state.textContent = failureText(error);
      this.#dialog.scrollTop = 0;
      return;
    }
    this.#submit.disabled = true;
    this.#state.textContent = "Applying…";
    try {
      const outcome = await performWorkspaceAction(current.catalog, current.action, {
        target: current.target,
        submission,
      });
      if (this.#current === current && current.catalog === this.#options.lifecycle.catalog) {
        this.#dialog.close();
        this.#options.onResult(outcome, current.target);
      }
    } catch (error) {
      if (this.#current === current) {
        this.#state.textContent = failureText(error);
        if (submission.launch === undefined) {
          this.#state.append(" Cancel and reopen this action to use the refreshed workspace.");
        } else {
          offerLaunchLookup(submission.seat, {
            state: this.#state,
            submit: this.#submit,
            catalog: current.catalog,
            lifecycle: this.#options.lifecycle,
            isCurrent: () =>
              this.#current === current &&
              this.#dialog.open &&
              this.#options.lifecycle.catalog === current.catalog,
            onSeat: (seat: string): void => {
              this.#dialog.close();
              this.#options.onSeat(seat);
            },
          });
        }
        this.#dialog.scrollTop = 0;
      }
    } finally {
      this.#options.onRefresh();
    }
  }

  disconnect(): void {
    this.#current = undefined;
    if (this.#dialog.open) {
      this.#dialog.close();
    }
  }
}
