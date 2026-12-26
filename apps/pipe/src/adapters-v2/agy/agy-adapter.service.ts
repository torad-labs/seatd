import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { InputFact, TurnEndedFact } from "../../acp/acp-interaction.types.ts";
import type { SaidFact, SessionFact, TurnUsedFact } from "../../acp/acp-interaction-work.types.ts";
import { INPUT_FLAGS, inputBlocksOf } from "../../acp/acp-record-actions.policy.ts";
import { Conversation } from "../acp/rpc-turns.service.ts";
import { accepted, type LineAdapter, lineAdapter, type Protocol, refused } from "../pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "../pipe-adapter.types.ts";
import type { Evidence } from "../pipe-evidence.service.ts";
import { framed, recordOf } from "../pipe-lines.policy.ts";
import { AgyCards } from "./agy-cards.service.ts";
import { AGY_CATALOG, DESKTOP_CATALOG } from "./agy-catalog.policy.ts";
import { answerIn, isSessionFact, type RecordAnswer } from "./agy-record.policy.ts";
import { AgyRequests } from "./agy-requests.service.ts";
import { endDetailOf, isUsageDue } from "./agy-turn-ending.policy.ts";
import { AgyWork } from "./agy-work.service.ts";

/*
 * agy, by the record its bridge keeps of what it did and saw (`acp/acp-interaction.types.ts`) and not by what the
 * bridge draws for Desktop. The bridge is told what to do in the same words an action has, and nothing here knows how
 * agy, or Desktop, is spoken to.
 */

const SETTINGS: ReadonlyMap<string, string> = new Map([
  ["set_model", "model"],
  ["set_effort", "effort"],
  ["set_mode", "mode"],
]);
/** Inputs that are nobody's any more. Any other still waits for the program's word. */
const SETTLED: ReadonlySet<InputFact["status"]> = new Set([
  "entered",
  "absorbed",
  "withdrawn",
  "dropped",
  "uncertain",
]);

class AgySession implements Protocol {
  readonly turns: Conversation;
  readonly cards: AgyCards;
  readonly work: AgyWork;
  readonly owner: string;
  /** The settings asked for that are not answered yet, by the action's id. */
  readonly settings = new Set<string>();
  readonly requests: AgyRequests;
  /** What was last said of each input the program was given or is to be given. */
  readonly waiting = new Map<string, InputFact>();
  /** The turn that ended and whose usage is still to be told, which its end waits for. */
  ended: TurnEndedFact | undefined;
  /** What the turn said since its last call. */
  said = "";
  constructor(source: Evidence, owner: string) {
    this.turns = new Conversation(source);
    this.cards = new AgyCards(this.turns, owner);
    this.work = new AgyWork(this.turns, owner);
    this.requests = new AgyRequests(this.turns);
    this.owner = owner;
  }

  act(action: DriverAction): DriverResult {
    const { id, name, actor, payload } = action;
    if (actor !== this.owner || !this.requests.admit(action)) {
      return refused("unauthorized or duplicate action");
    }
    const setting = SETTINGS.get(name);
    if (setting !== undefined) {
      return this.set(action, payload.value ?? payload[setting]);
    }
    if (name === "stop_task") {
      const task = this.work.stop(id, payload.task);
      if (task === undefined) {
        return refused("task not running");
      }
      return accepted([framed({ action: id, name, payload: { task } })]);
    }
    if (name === "permission" || name === "question") {
      const answer = this.cards.answer(action);
      if (answer === undefined) {
        return refused("stale or unauthorized prompt answer");
      }
      return accepted([framed({ action: id, name, payload: answer })]);
    }
    return this.requests.act(action) ?? this.message(action);
  }

  message({ id, name, payload }: DriverAction): DriverResult {
    if (name === "interrupt") {
      if (this.ended !== undefined || payload.turn !== this.turns.active?.turn) {
        return refused("turn not open");
      }
      return accepted([framed({ action: id, name, payload: {} })]);
    }
    if (name !== "input") {
      return refused("unknown action");
    }
    const input = {
      text: payload.text,
      ...(Array.isArray(payload.blocks) && { blocks: inputBlocksOf(payload.blocks) }),
      ...Object.fromEntries(INPUT_FLAGS.map((flag) => [flag, payload[flag]])),
    };
    return accepted([framed({ action: id, name, payload: input })]);
  }

  set({ id, name }: DriverAction, value: unknown): DriverResult {
    let payload: Fields = {};
    if (isName(value)) {
      payload = { value };
    } else if (name !== "set_model" || value !== undefined) {
      return refused(`missing ${SETTINGS.get(name)}`);
    }
    // A model change that names none goes back to the default, which the session knows.
    this.settings.add(id);
    return accepted([framed({ action: id, name, payload })]);
  }

  line(line: string): readonly AdapterFact[] {
    const record = recordOf(line);
    // What a line made before it could not be read was told with that line.
    this.turns.facts.length = 0;
    if (record === undefined) {
      if (line.trim().length > 0) {
        throw new Error("the bridge wrote a line that is no record");
      }
      return [];
    }
    const answer = answerIn(record);
    if (answer !== undefined) {
      this.answered(answer);
    } else if (isSessionFact(record)) {
      this.observe(record);
    } else if (!(this.requests.receive(record) || this.work.display(record))) {
      throw new Error("the bridge told a fact this adapter does not know");
    }
    return this.turns.facts.splice(0);
  }

  answered(answer: RecordAnswer): void {
    if (this.requests.answered(answer)) {
      return;
    }
    const { action, refusal } = answer;
    this.work.stopAnswered(action, refusal, answer.code);
    if (!this.settings.delete(action)) {
      return;
    }
    if (refusal === undefined) {
      this.turns.emit("session", { status: "ready", action });
    } else {
      this.turns.emit("session", { status: "failed", action, detail: refusal });
    }
  }

  observe(fact: SessionFact): void {
    switch (fact.kind) {
      case "generation":
        if (fact.status === "bound") {
          this.finish(undefined);
        }
        break;
      case "input":
        this.input(fact);
        break;
      case "turn":
        if (fact.status === "opened") {
          this.finish(undefined);
          this.said = "";
          this.turns.observe(fact);
        } else {
          this.end(fact);
        }
        break;
      case "prompt":
        if (fact.status === "opened") {
          this.cards.open(fact);
        } else {
          this.cards.settle(fact);
        }
        break;
      case "said":
        this.say(fact);
        break;
      case "tool":
        if (fact.status === "started") {
          this.said = "";
        }
        this.work.tool(fact);
        break;
      case "toolReport":
        this.turns.emit("notice", {
          status: "toolResult",
          call: fact.call,
          text: fact.text,
          isError: fact.isError,
        });
        break;
      case "task":
        this.work.task(fact);
        break;
      case "settings":
      case "compaction":
        this.work.note(fact);
        break;
      default:
        this.usage(fact);
    }
  }

  input(fact: InputFact): void {
    // The bridge gives the next message only once it told what the last turn used. What it never told is not coming.
    if (fact.status === "dispatched") {
      this.finish(undefined);
    }
    this.turns.observe(fact);
    this.requests.releaseUnsent(this.owner, fact);
    if (SETTLED.has(fact.status)) {
      this.waiting.delete(fact.input);
    } else {
      this.waiting.set(fact.input, fact);
    }
  }

  say({ status, turn, text }: SaidFact): void {
    const { active, parents } = this.turns;
    if (active === undefined || !this.turns.isOpen(turn)) {
      return;
    }
    if (status === "end") {
      this.turns.emit("said", { turn: active.turn, kind: "text", text, isEnd: true }, parents);
      return;
    }
    if (status === "text") {
      this.said += text;
    }
    this.turns.emit("said", { turn: active.turn, kind: status, text }, parents);
  }

  end(fact: TurnEndedFact): void {
    if (this.ended !== undefined || !this.turns.isOpen(fact.turn)) {
      return;
    }
    this.ended = fact;
    if (!isUsageDue(fact)) {
      this.finish(undefined);
    }
  }

  usage(fact: TurnUsedFact): void {
    this.work.used(fact);
    if (this.ended?.turn === fact.turn) {
      this.finish(fact.error);
    }
  }

  /** Tells the end that was held back, if one was. */
  finish(error: string | undefined): void {
    const { ended, said } = this;
    if (ended === undefined) {
      return;
    }
    this.ended = undefined;
    this.work.turnOver();
    this.turns.end(ended, endDetailOf({ error, said }));
  }

  /** An input given that nothing was heard of since is uncertain. One not given yet will never be. */
  abandon({ input, status, turn, ...rest }: InputFact): void {
    const { active } = this.turns;
    if (status !== "dispatched") {
      this.input({ ...rest, input, status: "dropped", turn: undefined, evidence: undefined });
    } else if (active?.opener === input) {
      this.input({ ...rest, input, status: "uncertain", turn: active.turn, evidence: undefined });
    } else {
      this.input({ ...rest, input, status: "uncertain", turn, evidence: undefined });
    }
  }

  /** The bridge is gone: whatever is still open ends here, and nobody will say how it went. */
  retire(): readonly AdapterFact[] {
    const { turns } = this;
    turns.facts.length = 0;
    this.finish(undefined);
    this.cards.lose();
    this.work.lose();
    for (const input of [...this.waiting.values()]) {
      this.abandon(input);
    }
    turns.end({ outcome: "replaced", reply: undefined }, this.said);
    return turns.facts.splice(0);
  }
}

function agyAdapter(owner: string, options?: { readonly isSessionOwner: boolean }): LineAdapter {
  if (!isName(owner)) {
    throw new Error("missing owner");
  }
  let catalog = AGY_CATALOG;
  if (options?.isSessionOwner === true) {
    catalog = DESKTOP_CATALOG;
  }
  return lineAdapter(catalog, (source) => new AgySession(source, owner));
}

export { agyAdapter };
