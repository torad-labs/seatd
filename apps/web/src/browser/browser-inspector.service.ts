import { readStatusResult, type StatusResult } from "@seatd/protocol/verb-results-status";
import { SESSION_INSPECT_VERB, type SessionInspection } from "@seatd/protocol/verb-session-identity";
import { activityLabel, failureText } from "./browser-labels.policy.ts";
import type { BrowserSessionLifecycle } from "./browser-session-lifecycle.service.ts";
import { requiredElement } from "./browser-view.adapter.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";

interface InspectorTarget {
  readonly seat: string;
  readonly catalog: BrowserWire;
  readonly isControl: boolean;
  isCurrent(): boolean;
}

interface InspectorOptions {
  readonly lifecycle: BrowserSessionLifecycle;
  seat(): string | undefined;
}

function readTarget(options: InspectorOptions): InspectorTarget | undefined {
  const { lifecycle } = options;
  const { catalog, session } = lifecycle;
  const seat = options.seat();
  if (catalog === undefined || session === undefined || seat === undefined) {
    return undefined;
  }
  return {
    catalog,
    seat,
    isControl: session.mode === "control",
    isCurrent: (): boolean => catalog === lifecycle.catalog && session === lifecycle.session,
  };
}

function activityDetails(status: StatusResult): string {
  const evidence = status.activity?.evidence;
  if (evidence === undefined) {
    return `${activityLabel(status)} · Detailed evidence is unavailable from this daemon.`;
  }
  const lines = [
    `${activityLabel(status)} · ${evidence.reason}`,
    `Observed ${new Date(evidence.sampledAt).toLocaleTimeString()} · ${evidence.coverage} coverage`,
    `${evidence.processCount} processes · ${evidence.terminalInputCount} terminal input waits`,
  ];
  if (evidence.uncertainties.length > 0) {
    lines.push(`Uncertainty: ${evidence.uncertainties.join("; ")}`);
  }
  return lines.join("\n");
}

/** A dialog retains its initiating seat and observed session selection across focus changes. */
export class BrowserInspector {
  readonly #options: InspectorOptions;
  readonly #dialog = requiredElement<HTMLDialogElement>("inspector-dialog");
  readonly #state = requiredElement("inspector-state");
  readonly #activity = requiredElement("inspector-activity");
  readonly #session = requiredElement("inspector-session");
  readonly #candidates = requiredElement<HTMLSelectElement>("inspector-candidates");
  readonly #bind = requiredElement<HTMLButtonElement>("inspector-bind");
  readonly #clear = requiredElement<HTMLButtonElement>("inspector-clear");
  #target: InspectorTarget | undefined;
  #inspection: SessionInspection | undefined;
  #generation = 0;

  constructor(options: InspectorOptions) {
    this.#options = options;
    requiredElement("inspect").addEventListener("click", () => this.#open());
    requiredElement("inspector-close").addEventListener("click", () => this.#dialog.close());
    requiredElement("inspector-refresh").addEventListener("click", () =>
      options.lifecycle.run(() => this.#refresh()),
    );
    this.#bind.addEventListener("click", () => options.lifecycle.run(() => this.#change("sessionBind")));
    this.#clear.addEventListener("click", () => options.lifecycle.run(() => this.#change("sessionClear")));
    this.#dialog.addEventListener("close", () => {
      this.#generation += 1;
      this.#target = undefined;
      this.#inspection = undefined;
      this.#disable();
    });
  }

  disconnect(): void {
    this.#generation += 1;
    this.#inspection = undefined;
    this.#disable();
    if (this.#dialog.open) {
      this.#state.textContent = "Disconnected. Reconnect, then reopen Inspect for this seat.";
    }
  }

  #open(): void {
    const target = readTarget(this.#options);
    if (target === undefined) {
      return;
    }
    this.#target = target;
    requiredElement("inspector-title").textContent = `Inspect ${target.seat}`;
    this.#activity.textContent = "";
    this.#session.textContent = "";
    this.#dialog.showModal();
    this.#options.lifecycle.run(() => this.#refresh());
  }

  #disable(): void {
    this.#bind.disabled = true;
    this.#clear.disabled = true;
    this.#candidates.disabled = true;
  }

  #isCurrent(target: InspectorTarget, generation: number): boolean {
    return (
      this.#dialog.open && this.#target === target && target.isCurrent() && this.#generation === generation
    );
  }

  #showInspection(inspection: SessionInspection): void {
    this.#inspection = inspection;
    this.#session.textContent = `${inspection.state} · ${inspection.reason}\nProcess coverage: ${inspection.coverage}\nObserved session: ${inspection.sessionId ?? "Not identified"}`;
    this.#candidates.replaceChildren();
    for (const candidate of inspection.candidates) {
      this.#candidates.add(new Option(`${candidate.sessionId} · ${candidate.path}`, candidate.sessionId));
    }
    if (inspection.sessionId !== null) {
      this.#candidates.value = inspection.sessionId;
    }
    this.#disable();
    const target = this.#target;
    if (target?.isControl === true && target.isCurrent() && inspection.selection !== null) {
      this.#candidates.disabled = inspection.candidates.length === 0;
      this.#bind.disabled = inspection.candidates.length === 0;
      this.#clear.disabled = false;
    }
    if (target?.isControl !== true) {
      this.#state.textContent = "Watch access · Session selection requires Control access.";
    }
  }

  async #refresh(): Promise<void> {
    const target = this.#target;
    if (target === undefined || !target.isCurrent()) {
      return;
    }
    this.#generation += 1;
    const generation = this.#generation;
    this.#inspection = undefined;
    this.#disable();
    this.#state.textContent = "Reading activity and session evidence…";
    try {
      const [statusWire, sessionWire] = await Promise.all([
        target.catalog.call("status", { seat: target.seat }),
        target.catalog.call("sessionInspect", { seat: target.seat }),
      ]);
      if (!this.#isCurrent(target, generation)) {
        return;
      }
      const status = readStatusResult(statusWire);
      const inspection = SESSION_INSPECT_VERB.readResult(sessionWire);
      if (!(status.ok && inspection.ok) || inspection.value.seat !== target.seat) {
        throw new Error("Cannot read this seat's evidence. Try Refresh.");
      }
      this.#activity.textContent = activityDetails(status.value);
      this.#state.textContent =
        "Select a live candidate to set this seat's session without restarting its program.";
      this.#showInspection(inspection.value);
    } catch (error) {
      if (this.#isCurrent(target, generation)) {
        this.#state.textContent = failureText(error);
      }
    }
  }

  async #change(verb: "sessionBind" | "sessionClear"): Promise<void> {
    const target = this.#target;
    const inspection = this.#inspection;
    if (
      target?.isControl !== true ||
      !target.isCurrent() ||
      inspection === undefined ||
      inspection.selection === null
    ) {
      return;
    }
    const sessionId = this.#candidates.value;
    if (
      verb === "sessionBind" &&
      !inspection.candidates.some((candidate) => candidate.sessionId === sessionId)
    ) {
      return;
    }
    this.#generation += 1;
    const generation = this.#generation;
    this.#disable();
    this.#state.textContent = "Checking the observed process and session selection…";
    const args = { seat: target.seat, selection: inspection.selection };
    try {
      let request: { seat: string; selection: string; sessionId?: string } = args;
      if (verb === "sessionBind") {
        request = { ...args, sessionId };
      }
      const result = SESSION_INSPECT_VERB.readResult(await target.catalog.call(verb, request));
      if (!this.#isCurrent(target, generation)) {
        return;
      }
      if (!result.ok || result.value.seat !== target.seat) {
        throw new Error("Cannot read the session selection. Try Refresh.");
      }
      this.#state.textContent = "Session selection updated.";
      this.#showInspection(result.value);
    } catch (error) {
      if (this.#isCurrent(target, generation)) {
        this.#inspection = undefined;
        this.#state.textContent = `${failureText(error)} Refresh before choosing again.`;
      }
    }
  }
}
