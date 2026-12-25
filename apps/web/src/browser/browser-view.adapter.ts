import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import type { WebSession } from "../control/web-access.types.ts";
import { accessLabel, rosterLabel } from "./browser-labels.policy.ts";

export function requiredElement<ElementType extends HTMLElement>(id: string): ElementType {
  const element = document.querySelector<ElementType>(`#${id}`);
  if (element === null) {
    throw new Error(`Missing page element: ${id}`);
  }
  return element;
}

export class BrowserView {
  readonly pairing = requiredElement("pairing");
  readonly workspace = requiredElement("workspace");
  readonly pairForm = requiredElement<HTMLFormElement>("pair-form");
  readonly pairCode = requiredElement<HTMLInputElement>("pair-code");
  readonly reconnect = requiredElement<HTMLButtonElement>("reconnect");
  readonly logout = requiredElement<HTMLButtonElement>("logout");
  readonly filter = requiredElement<HTMLInputElement>("seat-filter");
  readonly select = requiredElement<HTMLSelectElement>("seat-select");
  readonly terminal = requiredElement("terminal");
  readonly history = requiredElement<HTMLButtonElement>("history");
  readonly keyboard = requiredElement<HTMLButtonElement>("keyboard");
  readonly historyDialog = requiredElement<HTMLDialogElement>("history-dialog");
  readonly ctrl = requiredElement<HTMLButtonElement>("ctrl");
  readonly #notice = requiredElement("notice");
  readonly #activity = requiredElement("activity");
  readonly #historyText = requiredElement("history-text");
  readonly #historyState = requiredElement("history-state");

  showAccess(session: WebSession): void {
    requiredElement("work").dataset.access = session.mode;
    this.pairing.hidden = true;
    this.workspace.hidden = false;
    this.logout.hidden = false;
    requiredElement("access").textContent = `${accessLabel(session.mode)} access · ${session.role}`;
    requiredElement("mode").textContent = "Watch only";
    if (session.mode === "control") {
      requiredElement("mode").textContent = "Control";
    }
    this.keyboard.hidden = session.mode !== "control";
  }

  showPairing(): void {
    this.pairing.hidden = false;
    this.workspace.hidden = true;
    this.logout.hidden = true;
    this.reconnect.hidden = true;
  }

  connection(text: string, isConnected: boolean): void {
    requiredElement("connection").textContent = text;
    this.reconnect.hidden = isConnected;
  }

  notice(reason?: string): void {
    this.#notice.hidden = reason === undefined;
    this.#notice.textContent = reason ?? "";
  }

  showSeats(options: {
    seats: readonly SeatRow[];
    selected: string | undefined;
    onSelect(seat: string): void;
  }): void {
    const list = requiredElement("seat-list");
    list.replaceChildren();
    this.select.replaceChildren(new Option("Choose a seat", ""));
    const filter = this.filter.value.toLocaleLowerCase();
    for (const seat of options.seats) {
      this.select.add(new Option(rosterLabel(seat), seat.seat));
      if (seat.seat.toLocaleLowerCase().includes(filter)) {
        const button = document.createElement("button");
        button.textContent = rosterLabel(seat);
        button.setAttribute("aria-current", String(seat.seat === options.selected));
        button.addEventListener("click", () => options.onSelect(seat.seat));
        list.append(button);
      }
    }
    this.select.value = options.selected ?? "";
    requiredElement("seat-count").textContent = String(options.seats.length);
    requiredElement("empty-list").hidden = options.seats.length > 0;
  }

  selected(options: { seat: string; isControl: boolean }): void {
    requiredElement("seat-name").textContent = options.seat;
    requiredElement("terminal-empty").hidden = true;
    requiredElement("touch-keys").hidden = !options.isControl;
    this.history.disabled = false;
    requiredElement<HTMLButtonElement>("inspect").disabled = false;
    this.keyboard.hidden = !options.isControl;
  }

  clearSelection(): void {
    requiredElement("seat-name").textContent = "Choose a seat";
    requiredElement("terminal-empty").hidden = false;
    requiredElement("touch-keys").hidden = true;
    this.history.disabled = true;
    this.keyboard.hidden = true;
    requiredElement<HTMLButtonElement>("inspect").disabled = true;
    this.activity("No seat selected");
  }

  controlReady(isReady: boolean): void {
    this.keyboard.disabled = !isReady;
    for (const button of document.querySelectorAll<HTMLButtonElement>("#touch-keys button")) {
      button.disabled = !isReady;
    }
  }

  activity(text: string): void {
    this.#activity.textContent = text;
  }

  historyText(options: { text: string; state: string }): void {
    this.#historyText.textContent = options.text;
    this.#historyState.textContent = options.state;
  }
}
