import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import type { LineAdapter } from "../adapters-v2/pipe-adapter.service.ts";
import type { DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import type { OpenTranslatorResult } from "../translators-v2/pipe-translator.service.ts";
import { driverAction } from "./pipe-driver-action.policy.ts";

type Session = Extract<OpenTranslatorResult, { ok: true }>["session"];

interface AgentLink {
  readonly adapter: LineAdapter;
  readonly session: Session;
  readonly owner: string;
  now(): number;
  tell(line: string): void;
  give(action: string): void;
}

/**
 * A built-in adapter and translator share the program's input loop. Process each transition completely before
 * returning to that loop: queuing another copy of stdin lets an opening session start a turn before Send Now.
 */
class AgentSession {
  readonly link: AgentLink;
  sequence = 0;
  readonly settings = new Set<string>();
  readonly stops = new Set<string>();

  constructor(link: AgentLink) {
    this.link = link;
  }

  place(): { child: number; seq: number; at: number } {
    this.sequence += 1;
    return { child: this.link.session.generation, seq: this.sequence, at: this.link.now() };
  }

  settle(id: string, refusal?: string): void {
    const place = this.place();
    const { owner, session } = this.link;
    let outcome: "applied" | "refused" = "applied";
    if (refusal !== undefined) {
      outcome = "refused";
    }
    const receipt = {
      sender: owner,
      id,
      generation: place.child,
      seq: place.seq,
      outcome,
      ...(refusal !== undefined && { detail: refusal }),
    };
    this.deliver(session.translate({ kind: "outcome", ...place, receipt }));
  }

  publish(fact: AdapterFact): void {
    this.deliver(this.link.session.translate({ kind: "fact", ...this.place(), fact }));
    const { action, status, detail } = fact.payload;
    if (fact.name === "session" && typeof action === "string" && this.settings.delete(action)) {
      if (status === "failed") {
        this.settle(action, String(detail ?? "setting refused"));
      } else {
        this.settle(action);
      }
    }
  }

  report(result: DriverResult): void {
    if (result.unread !== undefined) {
      throw new Error(result.unread);
    }
    for (const command of result.input) {
      this.link.give(command);
    }
    for (const fact of result.facts) {
      this.publish(fact);
    }
  }

  send(action: TranslatorAction): void {
    const { session, adapter, owner } = this.link;
    const request = driverAction(action.pipeAction, session.generation, owner);
    if (request === undefined) {
      this.settle(action.id, "action does not match its target");
      return;
    }
    const result = adapter.driver.actNow(request);
    if (result.outcome === "refused") {
      const reason = result.reason ?? "the program refused the action";
      if (request.name === "input") {
        const refusal = session.onRefused({ id: action.id, name: request.name, reason });
        if (refusal !== undefined) {
          this.deliver(refusal);
        }
      } else {
        this.settle(action.id, reason);
      }
      return;
    }
    // Register before dispatch: the program can answer in this very call.
    const isSetting = ["set_model", "set_effort", "set_mode"].includes(request.name);
    const isStop = request.name === "stop_task" || request.name === "stop_carried_task";
    if (isSetting) {
      this.settings.add(action.id);
    }
    if (isStop) {
      this.stops.add(action.id);
    }
    this.report(result);
    // Input facts settle messages. A synthetic applied receipt for a client-chosen
    // UUID could instead settle an outstanding control with the same id.
    if (!(isSetting || isStop || request.name === "input")) {
      this.settle(action.id);
    }
  }

  deliver(output: TranslatorOutput | Promise<TranslatorOutput>): void {
    if (output instanceof Promise) {
      throw new Error("an in-process session needs a synchronous translator");
    }
    for (const frame of output.frames) {
      this.link.tell(frame);
    }
    for (const action of output.actions) {
      this.send(action);
    }
  }

  client(line: string): void {
    this.deliver(this.link.session.accept(line));
  }

  receive(chunk: string, isFinal = false): void {
    const { adapter, session } = this.link;
    this.report(adapter.driver.receiveNow({ generation: session.generation, chunk, isFinal }));
  }
}

export { AgentSession };
