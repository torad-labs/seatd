import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import { parseJsonRecordLine, recordField } from "../../acp/acp-json.policy.ts";
import { type ActivityEdge, barriers } from "../../actions-v2/drain-barriers.machine.ts";
import { accepted, refused } from "../pipe-adapter.service.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "../pipe-adapter.types.ts";
import type { Evidence } from "../pipe-evidence.service.ts";
import { framed, Lines } from "../pipe-lines.policy.ts";
import { type ConnectionOptions, Entities } from "./rpc-entities.service.ts";
import type { Processes } from "./rpc-process.service.ts";
import { Conversation } from "./rpc-turns.service.ts";

type Reply = (result: JsonRecord | undefined, error: JsonRecord | undefined) => void;
interface Message {
  input: string;
  text: string;
}
interface Lifetime {
  readonly options: ConnectionOptions;
  readonly processes: Processes;
  readonly returned: Message[];
  hasLost: boolean;
}

abstract class Session {
  readonly events: Conversation;
  readonly entities: Entities;
  readonly life: Lifetime;
  readonly lines = new Lines();
  readonly pending = new Map<number, Reply>();
  readonly used = new Set<string>();
  readonly writes: string[] = [];
  readonly queued: Message[] = [];

  readonly source: Evidence;
  sequence = 0;
  session: string | undefined;
  readonly state: { isBusy: boolean; isRetired: boolean } = { isBusy: false, isRetired: false };
  constructor(source: Evidence, life: Lifetime) {
    this.source = source;
    this.events = new Conversation(source);
    this.entities = new Entities(this.events, life.options);
    this.life = life;
  }
  abstract initialize(): void;
  abstract open(settings: Fields): void;
  abstract send(message: Message, isSteer: boolean): void;
  abstract interrupt(): void;
  abstract incoming(method: string, params: JsonRecord, id: unknown): void;
  configure?(action: DriverAction): boolean;
  transcript?(output: ProgramOutput): void;
  settled?(turn: string): void;
  request(method: string, params: Fields, reply: Reply): void {
    this.sequence += 1;
    this.writes.push(framed({ jsonrpc: "2.0", id: this.sequence, method, params }));
    this.pending.set(this.sequence, reply);
  }
  unsupported(id: unknown): void {
    if (typeof id === "string" || typeof id === "number") {
      const code = -32_601;
      this.writes.push(framed({ jsonrpc: "2.0", id, error: { code, message: "unsupported request" } }));
    }
  }
  notify(method: string, params: Fields): void {
    this.writes.push(framed({ jsonrpc: "2.0", method, params }));
  }
  receive(output: ProgramOutput, isDriving: boolean): DriverResult {
    for (const line of this.lines.push(output.chunk, output.isFinal)) {
      const frame = parseJsonRecordLine(line);
      if (frame !== undefined) {
        const { id, method } = frame;
        if (typeof method === "string") {
          this.incoming(method, recordField(frame, "params") ?? {}, id);
        } else if (typeof id === "number" && (frame.result !== undefined || frame.error !== undefined)) {
          const cb = this.pending.get(id);
          this.pending.delete(id);
          cb?.(recordField(frame, "result"), recordField(frame, "error"));
        }
      }
    }
    if (isDriving) {
      this.pump();
      return this.take();
    }
    return accepted([], this.events.facts.splice(0));
  }
  take(): DriverResult {
    return accepted(this.writes.splice(0), this.events.facts.splice(0));
  }
  ready(session: string, settings: Fields = {}): void {
    this.session = session;
    this.state.isBusy = false;
    this.events.emit("session", { status: "ready", session, ...settings });
  }
  failed(reason: string): void {
    this.state.isBusy = false;
    // Never give a queued message to the old session under rejected settings.
    for (const row of this.queued.splice(0)) {
      this.events.emit("queue", { action: row.input, status: "removed" });
      this.events.trace.settleInput(row.input, { status: "dropped", reason });
    }
    this.events.emit("session", {
      status: "failed",
      reason,
      ...(this.session !== undefined && { retained: this.session }),
    });
  }
  drain(barrier: unknown): boolean {
    if (barrier !== "transport" && barrier !== "settlement" && barrier !== "handover") {
      return false;
    }
    const { generation } = this.source;
    const active: ActivityEdge[] = [];
    const mark = (kind: ActivityEdge["kind"]): void => {
      active.push({ generation, kind, id: kind, phase: "open" });
    };
    if (this.events.active !== undefined) {
      mark("turn");
    }
    if (this.entities.cards.size > 0) {
      mark("prompt");
    }
    if (this.state.isBusy || this.life.returned.length > 0) {
      mark("deferred");
    }
    if (this.life.hasLost || this.entities.hasLost || this.entities.tasks.size > 0) {
      mark("task");
    }
    if (this.life.processes.hasLive) {
      mark("child");
    }
    if (!barriers({ generation, active }, this.queued.length > 0 || this.writes.length > 0)[barrier]) {
      return false;
    }
    this.events.emit("drain", { barrier }, [], "inferred");
    return true;
  }
  act(action: DriverAction): DriverResult {
    const { actor, id, name } = action;
    const key = JSON.stringify([action.deliveredBy ?? actor, id]);
    if (this.used.has(key)) {
      return refused("duplicate action");
    }
    if (name === "question" || name === "permission") {
      const answer = this.entities.answer(action);
      if (answer === undefined) {
        return refused("invalid or unauthorized answer");
      }
      this.writes.push(answer);
    } else if (actor !== this.life.options.owner || !this.control(action)) {
      return refused("unauthorized, blocked or stale target");
    }
    this.used.add(key);
    this.pump();
    return this.take();
  }
  control(action: DriverAction): boolean {
    const { name, payload, id } = action;
    if (name === "drain") {
      return this.drain(payload.barrier);
    }
    const { active } = this.events;
    if (name === "interrupt") {
      if (active === undefined || active.turn !== payload.turn) {
        return false;
      }
      this.interrupt();
      return true;
    }
    if (name === "input" && typeof payload.text === "string") {
      if (
        (this.session === undefined && !this.state.isBusy) ||
        this.events.inputs.has(id) ||
        this.life.returned.some((row) => row.input === id)
      ) {
        return false;
      }
      this.enqueue({ input: id, text: payload.text });
      return true;
    }
    if (this.session === undefined || this.state.isBusy) {
      return false;
    }
    return this.ordinary(action);
  }
  ordinary(action: DriverAction): boolean {
    const { name, id, payload } = action;
    const { active } = this.events;
    if (
      name === "steer" &&
      !this.events.inputs.has(id) &&
      isName(payload.text) &&
      active !== undefined &&
      active.turn === payload.turn &&
      active.opener !== null &&
      this.canSteer()
    ) {
      this.events.admit(id);
      const message = { input: id, text: payload.text };

      this.events.dispatch(id);
      this.send(message, true);
      return true;
    }
    if (active !== undefined || this.entities.cards.size > 0 || this.queued.length > 0) {
      return false;
    }
    if (name === "open") {
      this.open(payload);
      return true;
    }
    return this.configure?.(action) ?? false;
  }
  canSteer(): boolean {
    return this.entities.cards.size === 0 && this.queued.length === 0;
  }
  enqueue(message: Message): void {
    this.events.admit(message.input);
    this.queued.push(message);
    this.events.emit("queue", { action: message.input, status: "queued" });
  }
  pump(): void {
    if (
      this.session === undefined ||
      this.state.isBusy ||
      this.events.active !== undefined ||
      this.entities.cards.size > 0
    ) {
      return;
    }
    const next = this.queued.shift();
    if (next === undefined) {
      return;
    }
    this.events.emit("queue", { action: next.input, status: "removed" });
    this.events.dispatch(next.input);
    this.send(next, false);
  }
  usage(quantity: unknown, mode: "snapshot" | "incremental" | "cumulative", provenance: string): void {
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 0) {
      return;
    }
    let measurement = "tokens";
    if (mode === "snapshot") {
      measurement = "context";
    }
    this.events.emit(
      "usage",
      {
        measurement,
        quantity,
        unit: "tokens",
        scope: `${this.source.generation}:${this.session}`,
        mode,
        provenance,
      },
      this.events.parents,
    );
  }
  retire(): AdapterFact[] {
    if (this.state.isRetired) {
      return [];
    }
    this.state.isRetired = true;
    this.entities.retire();
    this.life.hasLost ||= this.entities.hasLost;
    this.events.finish("replaced");
    for (const message of this.queued) {
      this.events.emit("queue", { action: message.input, status: "removed" });
      this.events.trace.settleInput(message.input, { status: "withdrawn", reason: "returned to launcher" });
      this.life.returned.push(message);
    }
    return this.events.facts.splice(0);
  }
}

export type { Lifetime, Message };
export { Session };
