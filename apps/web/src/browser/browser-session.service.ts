import { readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { bindBrowserControls } from "./browser-controls.adapter.ts";
import { captureHistory, readActivity } from "./browser-history.service.ts";
import { BrowserInspector } from "./browser-inspector.service.ts";
import { accessLabel } from "./browser-labels.policy.ts";
import { readBrowserNavigation } from "./browser-navigation.policy.ts";
import { BrowserPane } from "./browser-pane.service.ts";
import { BrowserSessionLifecycle } from "./browser-session-lifecycle.service.ts";
import { BrowserView, requiredElement } from "./browser-view.adapter.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";
import { BrowserWorkspaces } from "./browser-workspace.service.ts";
import type { TerminalView } from "./terminal-view.adapter.ts";

/**
 * How often the page reads the seat list, its workspaces and the shown seats' status again. The daemon's event stream
 * cannot replace this clock: it has no event for a program that changed scope, a renamed or removed seat, or an
 * edited workspace (docs/architecture.md, Readers).
 */
const ROSTER_POLL_MS = 5000;

export class BrowserSession {
  #navigation = readBrowserNavigation(location.search);
  readonly #view = new BrowserView();
  readonly #lifecycle = new BrowserSessionLifecycle({
    view: this.#view,
    onDisconnect: (): void => this.#disconnect(),
    onConnected: (): Promise<void> => this.#refresh(),
  });
  readonly #workspaces = new BrowserWorkspaces({
    lifecycle: this.#lifecycle,
    initialTarget: this.#navigation,
    onSeat: (seat: string): void => this.#choose(seat),
    seats: (): readonly SeatRow[] => this.#seats,
    onFocus: (pane: BrowserPane | undefined): void => this.#showFocus(pane),
    onModeChange: (isWorkspace: boolean): void => this.#modeChanged(isWorkspace),
    onRefresh: (): void => this.#run(() => this.#refresh()),
  });
  #single: BrowserPane | undefined;
  #selected: string | undefined;
  #seats: readonly SeatRow[] = [];
  #poll: ReturnType<typeof setTimeout> | undefined;
  #historyTarget: { readonly seat: string; readonly catalog: BrowserWire } | undefined;
  readonly #inspector = new BrowserInspector({
    lifecycle: this.#lifecycle,
    seat: (): string | undefined => this.#selected,
  });

  constructor() {
    this.#view.pairForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const code = this.#view.pairCode.value.trim();
      this.#run(async () => {
        await this.#lifecycle.pair(code);
        if (this.#lifecycle.session !== undefined && this.#view.pairCode.value.trim() === code) {
          this.#view.pairCode.value = "";
        }
      });
    });
    this.#view.reconnect.addEventListener("click", () => this.#run(() => this.#lifecycle.reconnect()));
    this.#view.logout.addEventListener("click", () => this.#run(() => this.#lifecycle.logout()));
    this.#view.filter.addEventListener("input", () => this.#renderSeats());
    this.#view.select.addEventListener("change", () => this.#choose(this.#view.select.value));
    this.#view.historyDialog.addEventListener("close", () => {
      this.#historyTarget = undefined;
    });
    bindBrowserControls({
      view: this.#view,
      terminal: (): TerminalView | undefined => this.#active()?.terminal,
      capture: (): Promise<void> => this.#capture(),
      run: (action: () => Promise<void>): void => this.#run(action),
    });
  }

  start(): Promise<void> {
    return this.#lifecycle.start();
  }
  report(error: unknown): void {
    this.#lifecycle.report(error);
  }
  #run(action: () => Promise<void>): void {
    this.#lifecycle.run(action);
  }
  #active(): BrowserPane | undefined {
    if (this.#workspaces.isSelected) {
      return this.#workspaces.focused();
    }
    return this.#single;
  }

  #disconnect(): void {
    this.#inspector.disconnect();
    this.#historyTarget = undefined;
    this.#view.historyDialog.close();
    clearTimeout(this.#poll);
    this.#single?.dispose();
    this.#single = undefined;
    this.#workspaces.disconnect();
    this.#view.controlReady(false);
  }

  async #refresh(): Promise<void> {
    const { catalog } = this.#lifecycle;
    if (catalog === undefined) {
      return;
    }
    try {
      const result = readListResult(await catalog.call("list"));
      if (catalog !== this.#lifecycle.catalog) {
        return;
      }
      if (!result.ok) {
        throw new Error("Cannot read the seat list.");
      }
      this.#seats = result.value.seats;
      this.#renderSeats();
      if (this.#navigation.kind === "invalid") {
        this.#showFocus(undefined);
        throw new Error(this.#navigation.reason);
      }
      await this.#workspaces.refresh();
      if (catalog !== this.#lifecycle.catalog) {
        return;
      }
      if (!this.#workspaces.isSelected) {
        const selected = this.#singleSelection();
        if (selected === undefined) {
          this.#single?.dispose();
          this.#single = undefined;
          this.#selected = undefined;
          this.#view.clearSelection();
        } else if (this.#single?.seat !== selected) {
          await this.#attach(selected);
        }
      }
      await this.#status();
    } finally {
      if (catalog === this.#lifecycle.catalog) {
        clearTimeout(this.#poll);
        this.#poll = setTimeout(() => this.#run(() => this.#refresh()), ROSTER_POLL_MS);
      }
    }
  }

  #renderSeats(): void {
    this.#view.showSeats({
      seats: this.#seats,
      selected: this.#selected,
      onSelect: (seat: string): void => this.#choose(seat),
    });
  }

  #singleSelection(): string | undefined {
    if (this.#navigation.kind === "seat") {
      const requested = this.#navigation.seat;
      if (this.#seats.some((row) => row.seat === requested)) {
        return requested;
      }
      this.#single?.dispose();
      this.#single = undefined;
      this.#showFocus(undefined);
      throw new Error(`Requested seat ${requested} is unavailable. Choose a seat or change the URL.`);
    }
    return this.#seats.find((row) => row.seat === this.#selected)?.seat ?? this.#seats[0]?.seat;
  }

  #choose(seat: string): void {
    if (seat === "") {
      return;
    }
    this.#navigation = { kind: "default" };
    this.#workspaces.leave();
    this.#run(() => this.#attach(seat));
  }

  #modeChanged(isWorkspace: boolean): void {
    this.#navigation = { kind: "default" };
    const seat = this.#selected ?? this.#seats[0]?.seat;
    this.#single?.dispose();
    this.#single = undefined;
    this.#showFocus(undefined);
    if (isWorkspace) {
      this.#view.activity("Choose a pane");
    } else if (seat !== undefined) {
      this.#run(() => this.#attach(seat));
    }
  }

  async #attach(seat: string): Promise<void> {
    const { session } = this.#lifecycle;
    if (session === undefined || this.#workspaces.isSelected) {
      return;
    }
    this.#single?.dispose();
    this.#view.terminal.replaceChildren();
    const pane = new BrowserPane({
      id: "single",
      seat,
      element: this.#view.terminal,
      session,
      shouldResizeCanonical: session.mode === "control",
      onState: (current: BrowserPane): void => {
        if (this.#single === current) {
          this.#showFocus(current);
        }
      },
      onNotice: (reason: string): void => this.#view.notice(reason),
    });
    this.#single = pane;
    this.#view.notice();
    this.#showFocus(pane);
    await pane.connect();
  }

  #showFocus(pane: BrowserPane | undefined): void {
    const { session } = this.#lifecycle;
    if (pane === undefined || session === undefined) {
      this.#selected = undefined;
      this.#view.clearSelection();
      this.#view.controlReady(false);
      return;
    }
    const hasChanged = this.#selected !== pane.seat;
    this.#selected = pane.seat;
    this.#view.selected({ seat: pane.seat, isControl: session.mode === "control" });
    this.#view.controlReady(pane.isAttached && session.mode === "control");
    this.#view.ctrl.setAttribute("aria-pressed", String(pane.terminal.isCtrl));
    const { cols, rows } = pane.terminal.size();
    requiredElement("dimensions").textContent = `${cols} × ${rows}`;
    if (pane.isAttached) {
      this.#view.connection(`${accessLabel(session.mode)} · connected`, true);
    } else {
      this.#view.connection(pane.state, pane.state === "Connecting…");
    }
    if (hasChanged) {
      this.#renderSeats();
    }
    this.#run(() => this.#status());
  }

  async #status(): Promise<void> {
    const pane = this.#active();
    const { catalog } = this.#lifecycle;
    if (pane === undefined || catalog === undefined) {
      return;
    }
    const activity = await readActivity(catalog, pane.seat);
    if (pane !== this.#active() || catalog !== this.#lifecycle.catalog) {
      return;
    }
    this.#view.activity(activity ?? "Seat disappeared");
    if (activity === undefined) {
      this.#view.controlReady(false);
    }
  }

  async #capture(): Promise<void> {
    const { catalog } = this.#lifecycle;
    if (catalog === undefined) {
      return;
    }
    if (this.#historyTarget === undefined && this.#selected !== undefined) {
      this.#historyTarget = { seat: this.#selected, catalog };
    }
    const target = this.#historyTarget;
    if (target === undefined) {
      return;
    }
    requiredElement("history-title").textContent = `History · ${target.seat}`;
    await captureHistory({
      ...target,
      view: this.#view,
      isCurrent: (): boolean => target === this.#historyTarget && catalog === this.#lifecycle.catalog,
    });
  }
}
