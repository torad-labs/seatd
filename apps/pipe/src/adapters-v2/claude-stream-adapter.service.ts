import type { AdapterFact, CorePayloads, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { isOwnFrame, resultOwnerOfFrame } from "../pipe/pipe-open-turn.policy.ts";
import { endsTurn, readResultFrame } from "../pipe/pipe-result.policy.ts";
import { CATALOG } from "./claude-catalog.policy.ts";
import { assistantText, streamText, taskOf, usageOf } from "./claude-observations.policy.ts";
import { ClaudeRequests } from "./claude-requests.service.ts";
import { ClaudeTools } from "./claude-tools.service.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { accepted, lineAdapter, type Protocol, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed, recordOf } from "./pipe-lines.policy.ts";

interface Reply {
  text: string;
  partial: string;
}
interface Active extends Reply {
  id: string;
  turn: string;
  opener: string | null;
  contributors: string[];
  stops: string[];
  isAmbiguous: boolean;
}
function ending(frame: Fields): CorePayloads["turnEnded"]["status"] {
  if (frame.subtype === "interrupted" || frame.stop_reason === "interrupted") {
    return "interrupted";
  }
  if (frame.subtype !== "success" || frame.is_error === true) {
    return "failed";
  }
  return "succeeded";
}
class ClaudeStream implements Protocol {
  readonly source: Evidence;
  readonly requests: ClaudeRequests;
  readonly tools: ClaudeTools;
  readonly foreground = new Map<string, Fields>();
  readonly tasks = new Map<string, AdapterFact>();
  readonly pending = new Map<string, string>();
  readonly interrupts = new Set<string>();
  readonly results: Set<string>;
  readonly used = new Set<string>();
  active: Active | undefined;
  unbound: (Reply & { candidates: Set<string> }) | undefined;
  sequence = 0;
  constructor(source: Evidence, owner: string, results: Set<string>) {
    this.source = source;
    this.requests = new ClaudeRequests(source, owner);
    this.tools = new ClaudeTools(source);
    this.results = results;
  }
  act(action: DriverAction): DriverResult {
    const { id, name, actor, payload } = action;
    const key = JSON.stringify([action.deliveredBy ?? actor, id]);
    if (actor !== this.requests.owner || this.used.has(key)) {
      return refused("unauthorized or duplicate action");
    }
    this.used.add(key);
    if (name === "input") {
      const line = framed({
        type: "user",
        uuid: id,
        message: { role: "user", content: payload.text },
        ...Object.fromEntries([["parent_tool_use_id", null]]),
      });
      const admitted = this.source.fact("input", { input: id, status: "accepted" });
      const dispatched = this.source.fact(
        "input",
        { input: id, status: "dispatched" },
        { parents: [admitted.id] },
      );
      this.pending.set(id, dispatched.id);
      return accepted([line], [admitted, dispatched]);
    }
    if (name === "interrupt") {
      if (this.active === undefined || payload.turn !== this.active.turn) {
        return refused("turn not open");
      }
      this.interrupts.add(id);
      return accepted([
        framed({
          type: "control_request",
          ...Object.fromEntries([["request_id", id]]),
          request: { subtype: "interrupt" },
        }),
      ]);
    }
    return this.requests.answer(action);
  }
  begin(opener: string | null, parents: string[], isAmbiguous = false): AdapterFact {
    this.sequence += 1;
    const turn = `${this.source.generation}:turn:${this.sequence}`;
    const fact = this.source.fact("turnOpened", { turn, opener }, { parents });
    const reply = this.unbound;
    this.unbound = undefined;
    this.active = {
      turn,
      opener,
      id: fact.id,
      contributors: [],
      stops: [],
      text: reply?.text ?? "",
      partial: reply?.partial ?? "",
      isAmbiguous: isAmbiguous || (reply !== undefined && opener !== null && !reply.candidates.has(opener)),
    };
    return fact;
  }
  echo(input: unknown): AdapterFact[] {
    if (!isName(input)) {
      return [];
    }
    const sent = this.pending.get(input);
    if (sent === undefined) {
      return [];
    }
    this.pending.delete(input);
    const facts: AdapterFact[] = [];
    let status = "absorbed";
    if (this.active === undefined) {
      facts.push(this.begin(input, [sent]));
      status = "entered";
    } else {
      this.active.contributors.push(input);
    }
    const { active } = this;
    if (active === undefined) {
      throw new Error("no open turn");
    }
    facts.push(
      this.source.fact("input", { input, status, turn: active.turn }, { parents: [sent, active.id] }),
    );
    return facts;
  }
  finish(active: Active, status: CorePayloads["turnEnded"]["status"], reply: string | null): AdapterFact {
    this.active = undefined;
    this.interrupts.clear();
    const { turn, opener, contributors, stops, id } = active;
    return this.source.fact(
      "turnEnded",
      { turn, opener, contributors, unconfirmed: [], status, reply },
      { parents: [id, ...stops] },
    );
  }
  bindResult(owner: string | null | undefined): AdapterFact[] {
    if (this.active !== undefined) {
      return [];
    }
    if (typeof owner === "string") {
      return this.echo(owner);
    }
    if (this.unbound !== undefined || this.pending.size > 0) {
      return [this.begin(null, [], owner !== null)];
    }
    return [];
  }
  result(frame: Fields): AdapterFact[] {
    const read = readResultFrame(this.results, frame);
    if (!endsTurn(read.disposition)) {
      return [];
    }
    if (read.key !== undefined) {
      this.results.add(read.key);
    }
    const owner = resultOwnerOfFrame(frame);
    const facts = this.bindResult(owner);
    const { active } = this;
    if (active === undefined || (owner !== undefined && owner !== active.opener)) {
      return [];
    }
    facts.push(...this.requests.clear("withdrawn"), ...this.tools.lost());
    let status = ending(frame);
    if (status === "succeeded" && active.isAmbiguous) {
      status = "incomplete";
    }
    let reply: string | null = null;
    if (status === "succeeded") {
      reply = active.text + active.partial;
      if (typeof frame.result === "string" && frame.result.length > 0) {
        reply = frame.result;
      }
    }
    const end = this.finish(active, status, reply);
    return [...facts, end, ...usageOf(this.source, frame, end)];
  }
  acknowledge(response: unknown): AdapterFact[] {
    const { active } = this;
    if (
      active === undefined ||
      !isObject(response) ||
      !isName(response.request_id) ||
      !this.interrupts.delete(response.request_id) ||
      response.subtype !== "success"
    ) {
      return [];
    }
    const fact = this.source.fact("interruptAcknowledged", { turn: active.turn }, { parents: [active.id] });
    active.stops.push(fact.id);
    return [fact];
  }
  output(frame: Fields): AdapterFact[] {
    const facts: AdapterFact[] = [];
    if (this.active === undefined && this.pending.size === 0) {
      facts.push(this.begin(null, []));
    }
    let reply = this.active ?? this.unbound;
    if (reply === undefined) {
      this.unbound = { text: "", partial: "", candidates: new Set(this.pending.keys()) };
      reply = this.unbound;
    }
    if (frame.type === "stream_event") {
      streamText(reply, frame.event);
    } else {
      reply.partial = "";
      reply.text = assistantText(reply.text, frame.message);
    }
    facts.push(...this.tools.started(frame.message, this.active));
    return facts;
  }
  line(line: string): AdapterFact[] {
    const frame = recordOf(line);
    if (frame === undefined || !isOwnFrame(frame)) {
      return [];
    }
    if (frame.type === "user") {
      return [...this.tools.ended(frame.message), ...this.echo(frame.uuid)];
    }
    if (frame.isReplay === true) {
      return [];
    }
    const { active } = this;
    switch (frame.type) {
      case "control_request": {
        const parents: string[] = [];
        if (active !== undefined) {
          parents.push(active.id);
        }
        return this.requests.open(frame, parents);
      }
      case "control_cancel_request":
        return this.requests.cancel(frame.request_id);
      case "control_response":
        return this.acknowledge(frame.response);
      case "result":
        return this.result(frame);
      case "system":
        return taskOf(this.source, frame, {
          tasks: this.tasks,
          foreground: this.foreground,
          owner: this.requests.owner,
          parent: active?.turn ?? this.requests.owner,
        });
      case "stream_event":
      case "assistant":
        return this.output(frame);
      default:
        return [];
    }
  }
  retire(): AdapterFact[] {
    const facts = [...this.requests.clear("lost"), ...this.tools.lost()];
    for (const [input, id] of this.pending) {
      facts.push(this.source.fact("input", { input, status: "uncertain" }, { parents: [id] }));
    }
    if (this.active !== undefined) {
      facts.push(this.finish(this.active, "replaced", null));
    }
    for (const start of this.tasks.values()) {
      facts.push(
        this.source.fact("taskEnded", { task: start.payload.task, status: "lost" }, { parents: [start.id] }),
      );
    }
    return facts;
  }
}
/** `name` is the program behind a bridge that speaks this wire, and is what its catalog says it is. */
function claudeStreamAdapter(owner: string, name = CATALOG.adapter): PipeAdapter {
  if (!isName(owner)) {
    throw new Error("missing owner");
  }
  const results = new Set<string>();
  return lineAdapter({ ...CATALOG, adapter: name }, (source) => new ClaudeStream(source, owner, results));
}

export { claudeStreamAdapter };
