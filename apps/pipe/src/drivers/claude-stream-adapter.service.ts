import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { isOwnFrame, resultOwnerOfFrame } from "../pipe/pipe-open-turn.policy.ts";
import { endsTurn, readResultFrame } from "../pipe/pipe-result.policy.ts";
import { ClaudeCaller } from "./claude-caller.service.ts";
import { CATALOG, catalogOf, SETUP_ACTION } from "./claude-catalog.policy.ts";
import { ClaudeInterrupts } from "./claude-interrupts.service.ts";
import { assistantText, isAnothersResult, streamText, takenBy } from "./claude-observations.policy.ts";
import { ClaudeRequests, messageLine } from "./claude-requests.service.ts";
import { ClaudeSessionFacts } from "./claude-session-facts.service.ts";
import { ClaudeSettings, SETTING_OF } from "./claude-settings.service.ts";
import { ClaudeSetup } from "./claude-setup.service.ts";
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
import { recordOf } from "./pipe-lines.policy.ts";

class ClaudeStream implements Protocol {
  readonly source: Evidence;
  readonly requests: ClaudeRequests;
  readonly tools: ClaudeTools;
  readonly tasks: ClaudeTasks;
  readonly session: ClaudeSessionFacts;
  readonly settings: ClaudeSettings;
  readonly setup: ClaudeSetup;
  readonly usage: ClaudeUsage;
  readonly caller: ClaudeCaller;
  readonly pending = new Map<string, string>();
  readonly interrupts: ClaudeInterrupts;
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
    this.setup = new ClaudeSetup(source);
    this.results = results;
    this.usage = new ClaudeUsage(source);
    this.interrupts = new ClaudeInterrupts(source);
    const { requests, usage, pending } = this;
    this.caller = new ClaudeCaller({ source, requests, usage, pending, interrupts: this.interrupts.asked });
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
      return this.interrupts.stop(action, this.active);
    }
    if (name === "stop_task") {
      return this.tasks.stop(action);
    }
    if (name === SETUP_ACTION) {
      return this.setup.open(action);
    }
    const setting = SETTING_OF.get(name);
    if (setting !== undefined) {
      return this.settings.change(setting, action);
    }
    return this.requests.answer(action);
  }
  /** `own` are the program's own messages a turn that no input opened answers. */
  begin(opener: string | null, parents: string[], isAmbiguous = false, own: string[] = []): AdapterFact {
    this.sequence += 1;
    const turn = `${this.source.generation}:turn:${this.sequence}`;
    const fact = this.source.fact("turnOpened", { turn, opener }, { parents });
    const reply = this.unbound;
    this.unbound = undefined;
    if (reply !== undefined && (opener === null || !reply.candidates.has(opener))) {
      this.robbed = new Set([...this.robbed, ...reply.candidates]);
    }
    const isRobbed = opener !== null && this.robbed.delete(opener);
    this.active = openedTurn({ turn, opener, id: fact.id, own }, { reply, isAmbiguous, isRobbed });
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
    this.interrupts.asked.clear();
    const { turn, opener, contributors, stops, id } = active;
    return this.source.fact(
      "turnEnded",
      { turn, opener, contributors, unconfirmed: [], status, reply, ...(detail !== undefined && { detail }) },
      { parents: [id, ...stops] },
    );
  }
  /** A result with no turn open is its waiting input's, or one of the program's own: nobody's, if it names none. */
  bindResult(owner: string | null | undefined): AdapterFact[] {
    if (typeof owner === "string" && this.pending.has(owner)) {
      return this.echo(owner);
    }
    const isWaited = this.unbound !== undefined || this.pending.size > 0;
    return [this.begin(null, [], owner === undefined && isWaited, [owner].filter(isName))];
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
    const isOthers = this.active !== undefined && isAnothersResult(frame, this.active);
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
  /**
   * The turn that the messages a line names open: their input's, or one of the program's own, whatever else waits, when
   * nobody here sent them. Words that name none open one only when nothing waits (`isIdle`).
   */
  taken(frame: Fields, isIdle = false): AdapterFact[] {
    const named = takenBy(frame);
    const facts = named.flatMap((input) => this.echo(input));
    if (this.active === undefined && (isIdle || named.length > 0)) {
      facts.push(this.begin(null, [], false, named));
    }
    return facts;
  }
  output(frame: Fields): AdapterFact[] {
    const facts = this.taken(frame, this.pending.size === 0);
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
      return [...this.tools.ended(frame.message), ...this.echo(frame.uuid), ...this.taken(frame)];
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
          ...this.setup.answered(frame.response),
          ...this.interrupts.answered(frame.response, active),
          ...this.caller.replied(frame.response, active),
        ];
      case "result":
        return this.result(frame);
      case "system": {
        const begun = this.taken(frame);
        const turn = this.active?.turn;
        return [...begun, ...this.tasks.observe(frame, turn), ...this.session.system(frame, turn)];
      }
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
    facts.push(...this.tasks.lost(), ...this.settings.lost(), ...this.setup.lost());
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
