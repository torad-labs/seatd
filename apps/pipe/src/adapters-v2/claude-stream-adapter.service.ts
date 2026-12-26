import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { isOwnFrame, resultOwnerOfFrame } from "../pipe/pipe-open-turn.policy.ts";
import { endsTurn, readResultFrame } from "../pipe/pipe-result.policy.ts";
import { ClaudeCaller } from "./claude-caller.service.ts";
import { CATALOG, catalogOf } from "./claude-catalog.policy.ts";
import { answeredBy, assistantText, isAnothersResult, streamText } from "./claude-observations.policy.ts";
import { ClaudeRequests, messageLine } from "./claude-requests.service.ts";
import { ClaudeSessionFacts } from "./claude-session-facts.service.ts";
import { ClaudeSettings, SETTING_OF } from "./claude-settings.service.ts";
import { ClaudeTasks } from "./claude-tasks.service.ts";
import { ClaudeTools } from "./claude-tools.service.ts";
import type { ActiveTurn, Unbound } from "./claude-turn.types.ts";
import { type Ending, endingOf } from "./claude-turn-ending.policy.ts";
import { openedTurn } from "./claude-turn-opening.policy.ts";
import { ClaudeUsage } from "./claude-usage.service.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { accepted, type LineAdapter, lineAdapter, type Protocol, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed, recordOf } from "./pipe-lines.policy.ts";

class ClaudeStream implements Protocol {
  readonly source: Evidence;
  readonly requests: ClaudeRequests;
  readonly tools: ClaudeTools;
  readonly tasks: ClaudeTasks;
  readonly session: ClaudeSessionFacts;
  readonly settings: ClaudeSettings;
  readonly usage: ClaudeUsage;
  readonly caller: ClaudeCaller;
  readonly pending = new Map<string, string>();
  readonly interrupts = new Set<string>();
  readonly results: Set<string>;
  readonly used = new Set<string>();
  active: ActiveTurn | undefined;
  unbound: Unbound | undefined;
  /** The inputs whose answer may have been taken for another turn's. */
  robbed = new Set<string>();
  sequence = 0;
  constructor(source: Evidence, owner: string, results: Set<string>) {
    this.source = source;
    this.requests = new ClaudeRequests(source, owner);
    this.tools = new ClaudeTools(source);
    this.tasks = new ClaudeTasks(source, owner);
    this.session = new ClaudeSessionFacts(source);
    this.settings = new ClaudeSettings(source, this.session);
    this.results = results;
    this.usage = new ClaudeUsage(source);
    const { requests, usage, pending, interrupts } = this;
    this.caller = new ClaudeCaller({ source, requests, usage, pending, interrupts });
  }
  act(action: DriverAction): DriverResult {
    const { id, name, actor, payload } = action;
    const key = JSON.stringify([action.deliveredBy ?? actor, id]);
    if (actor !== this.requests.owner || this.used.has(key)) {
      return refused("unauthorized or duplicate action");
    }
    this.used.add(key);
    if (name === "input") {
      if (payload.turn !== undefined && payload.turn !== this.active?.turn) {
        return refused("turn not open");
      }
      const admitted = this.source.fact("input", { input: id, status: "accepted" });
      const dispatched = this.source.fact(
        "input",
        { input: id, status: "dispatched" },
        { parents: [admitted.id] },
      );
      this.pending.set(id, dispatched.id);
      return accepted([messageLine(id, payload.text)], [admitted, dispatched]);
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
    if (name === "stop_task") {
      return this.tasks.stop(action);
    }
    const setting = SETTING_OF.get(name);
    if (setting !== undefined) {
      return this.settings.change(setting, action);
    }
    return this.requests.answer(action);
  }
  begin(opener: string | null, parents: string[], isAmbiguous = false): AdapterFact {
    this.sequence += 1;
    const turn = `${this.source.generation}:turn:${this.sequence}`;
    const fact = this.source.fact("turnOpened", { turn, opener }, { parents });
    const reply = this.unbound;
    this.unbound = undefined;
    if (reply !== undefined && (opener === null || !reply.candidates.has(opener))) {
      this.robbed = new Set([...this.robbed, ...reply.candidates]);
    }
    const isRobbed = opener !== null && this.robbed.delete(opener);
    this.active = openedTurn({ turn, opener, id: fact.id }, { reply, isAmbiguous, isRobbed });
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
  finish(active: ActiveTurn, { status, reply, detail }: Ending): AdapterFact {
    this.active = undefined;
    this.interrupts.clear();
    const { turn, opener, contributors, stops, id } = active;
    return this.source.fact(
      "turnEnded",
      { turn, opener, contributors, unconfirmed: [], status, reply, ...(detail !== undefined && { detail }) },
      { parents: [id, ...stops] },
    );
  }
  /** A result with no turn open is one of its own, unless it is another message's and some still wait for theirs. */
  bindResult(owner: string | null | undefined): AdapterFact[] {
    const isWaited = this.unbound !== undefined || this.pending.size > 0;
    if (typeof owner === "string" && isWaited) {
      return this.echo(owner);
    }
    return [this.begin(null, [], owner !== null && isWaited)];
  }
  result(frame: Fields): AdapterFact[] {
    const read = readResultFrame(this.results, frame);
    if (!endsTurn(read.disposition)) {
      if (read.disposition === "duplicate") {
        this.usage.again(frame);
      }
      return [];
    }
    if (read.key !== undefined) {
      this.results.add(read.key);
    }
    const owner = resultOwnerOfFrame(frame);
    const facts: AdapterFact[] = [];
    const isOthers = this.active !== undefined && isAnothersResult(frame, this.active.opener);
    if (this.active === undefined) {
      facts.push(...this.bindResult(owner));
    }
    const { active } = this;
    if (active === undefined || isOthers) {
      // Another message's result ends nothing here. What it used is this turn's only if the message joined it.
      let spent: ActiveTurn | undefined;
      if (typeof owner === "string" && active?.contributors.includes(owner) === true) {
        spent = active;
      } else if (active !== undefined) {
        active.isMixed = true;
      }
      return this.usage.of(read, spent);
    }
    facts.push(...this.requests.endTurn(), ...this.tools.lost(), ...this.session.over(active.turn));
    const end = this.finish(active, endingOf(frame, active));
    return [...facts, end, ...this.usage.of(read, { turn: active.turn, id: end.id })];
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
    // A program's message that starts a turn is not echoed: the lines that answer it are what names it.
    const facts = answeredBy(frame).flatMap((input) => this.echo(input));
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
    facts.push(
      ...this.tools.started(frame.message, this.active),
      ...this.session.planned(frame.message, this.active?.turn),
    );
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
        return [
          ...this.tasks.answered(frame.response),
          ...this.settings.answered(frame.response),
          ...this.acknowledge(frame.response),
          ...this.caller.replied(frame.response, active),
        ];
      case "result":
        return this.result(frame);
      case "system":
        return [...this.tasks.observe(frame, active?.turn), ...this.session.system(frame, active?.turn)];
      case "stream_event":
      case "assistant":
        return this.output(frame);
      default:
        return [];
    }
  }
  retire(): AdapterFact[] {
    const facts = [...this.requests.lost(), ...this.tools.lost(), ...this.session.over(this.active?.turn)];
    for (const [input, id] of this.pending) {
      facts.push(this.source.fact("input", { input, status: "uncertain" }, { parents: [id] }));
    }
    if (this.active !== undefined) {
      facts.push(this.finish(this.active, { status: "replaced", reply: null }));
    }
    facts.push(...this.tasks.lost(), ...this.settings.lost());
    return facts;
  }
}
/** The adapter of a program that someone else drives, whose lines to it are read as they go by. */
interface ClaudeWire {
  readonly adapter: LineAdapter;
  said(frame: Fields): readonly AdapterFact[];
  reserve(response: unknown): ((isWritten: boolean) => AdapterFact[]) | undefined;
}
function claudeWire(owner: string, results: Set<string>, name = CATALOG.adapter): ClaudeWire {
  let wire: ClaudeStream | undefined;
  const adapter = lineAdapter(catalogOf(name), (source) => {
    wire = new ClaudeStream(source, owner, results);
    return wire;
  });
  return {
    adapter,
    reserve: (response: unknown) => wire?.requests.reserve(response),
    said: (frame: Fields): readonly AdapterFact[] =>
      wire?.caller.said(frame, wire.active !== undefined) ?? [],
  };
}
/** `name` is the program behind a bridge that speaks this wire, and is what its catalog says it is. */
function claudeStreamAdapter(owner: string, name = CATALOG.adapter): PipeAdapter {
  if (!isName(owner)) {
    throw new Error("missing owner");
  }
  return claudeWire(owner, new Set(), name).adapter;
}

export { claudeStreamAdapter, claudeWire };
