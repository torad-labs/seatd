import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import { accepted, lineAdapter, type Protocol, refused } from "../adapters-v2/pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import type { Evidence } from "../adapters-v2/pipe-evidence.service.ts";
import { framed, recordOf } from "../adapters-v2/pipe-lines.policy.ts";

/*
 * The facts of a session that runs in a terminal, from what its bridge says. `read` is the evidence that the program's
 * transcript shows it read that very input; how a turn began and ended is `transcript`. There is no interrupt and no
 * prompt here: those are for the person at the terminal.
 */

const TERMINAL_ADAPTER = "terminal";

const CATALOG: AdapterCatalog = {
  adapter: TERMINAL_ADAPTER,
  revision: "1",
  interfaces: ["conversation@1"],
  evidenceKinds: ["protocol", "read", "transcript"],
  facts: {
    input: { type: "object", required: ["input", "status"] },
    turnOpened: { type: "object", required: ["turn", "opener"] },
    turnEnded: {
      type: "object",
      required: ["turn", "opener", "status", "contributors", "unconfirmed", "reply"],
    },
  },
  actions: {
    input: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  },
};

interface Open {
  readonly turn: string;
  readonly opener: string | null;
  readonly id: string;
  readonly contributors: string[];
}

class TerminalFacts implements Protocol {
  readonly #source: Evidence;
  readonly #owner: string;
  readonly #sent = new Map<string, string>();
  readonly #used = new Set<string>();
  #open: Open | undefined;
  #turns = 0;
  #people = 0;

  constructor(source: Evidence, owner: string) {
    this.#source = source;
    this.#owner = owner;
  }

  act(action: DriverAction): DriverResult {
    const { id, actor, payload } = action;
    const key = JSON.stringify([action.deliveredBy ?? actor, id]);
    if (actor !== this.#owner || this.#used.has(key)) {
      return refused("unauthorized or duplicate action");
    }
    this.#used.add(key);
    return accepted([framed({ id, text: payload.text })], this.#dispatched(id));
  }

  #dispatched(input: string): AdapterFact[] {
    const admitted = this.#source.fact("input", { input, status: "accepted" });
    const sent = this.#source.fact("input", { input, status: "dispatched" }, { parents: [admitted.id] });
    this.#sent.set(input, sent.id);
    return [admitted, sent];
  }

  #begin(opener: string | null, parents: string[]): AdapterFact {
    this.#turns += 1;
    const turn = `${this.#source.generation}:turn:${this.#turns}`;
    const fact = this.#source.fact("turnOpened", { turn, opener }, { parents, evidence: "transcript" });
    this.#open = { turn, opener, id: fact.id, contributors: [] };
    return fact;
  }

  /** An input the transcript shows in a turn: the one that began it, or one that joined. */
  #entered(input: string, kind: "opener" | "joiner"): AdapterFact[] {
    const sent = this.#sent.get(input);
    if (sent === undefined) {
      return [];
    }
    this.#sent.delete(input);
    const facts: AdapterFact[] = [];
    if (kind === "opener") {
      facts.push(this.#begin(input, [sent]));
    } else if (this.#open === undefined) {
      facts.push(this.#begin(null, []));
    }
    const open = this.#open;
    if (open === undefined) {
      return facts;
    }
    let status = "entered";
    if (kind === "joiner") {
      status = "absorbed";
      open.contributors.push(input);
    }
    const payload = { input, status, turn: open.turn };
    return [...facts, this.#source.fact("input", payload, { parents: [sent, open.id], evidence: "read" })];
  }

  #gone(input: string, status: "dropped" | "uncertain"): AdapterFact[] {
    const sent = this.#sent.get(input);
    if (sent === undefined) {
      return [];
    }
    this.#sent.delete(input);
    return [this.#source.fact("input", { input, status }, { parents: [sent] })];
  }

  #end(reply: string | null, detail?: string): AdapterFact[] {
    const open = this.#open;
    if (open === undefined) {
      return [];
    }
    this.#open = undefined;
    const { turn, opener, contributors, id } = open;
    let status = "succeeded";
    if (reply === null) {
      status = "incomplete";
    }
    return [
      this.#source.fact(
        "turnEnded",
        {
          turn,
          opener,
          contributors,
          unconfirmed: [],
          status,
          reply,
          ...(detail !== undefined && { detail }),
        },
        { parents: [id], evidence: "transcript" },
      ),
    ];
  }

  line(line: string): readonly AdapterFact[] {
    const said = recordOf(line);
    const input = String(said?.input);
    switch (said?.event) {
      case "entered":
        return this.#entered(input, "opener");
      case "joined":
      case "absorbed":
        return this.#entered(input, "joiner");
      case "person": {
        this.#people += 1;
        const person = `person:${this.#source.generation}:${this.#people}`;
        return [...this.#dispatched(person), ...this.#entered(person, "joiner")];
      }
      case "dropped":
      case "uncertain":
        return this.#gone(input, said.event);
      case "ended": {
        const { reply } = said;
        if (said.isInterrupted === true) {
          return this.#end(null, "the turn was interrupted at the terminal");
        }
        if (typeof reply === "string") {
          return this.#end(reply);
        }
        return this.#end(null);
      }
      default:
        return [];
    }
  }

  retire(): readonly AdapterFact[] {
    const lost = [...this.#sent.keys()].flatMap((input) => this.#gone(input, "uncertain"));
    const open = this.#open;
    if (open === undefined) {
      return lost;
    }
    this.#open = undefined;
    const { turn, opener, contributors, id } = open;
    return [
      ...lost,
      this.#source.fact(
        "turnEnded",
        { turn, opener, contributors, unconfirmed: [], status: "replaced", reply: null },
        { parents: [id], evidence: "transcript" },
      ),
    ];
  }
}

function terminalAdapter(owner: string): PipeAdapter {
  return lineAdapter(CATALOG, (source) => new TerminalFacts(source, owner));
}

export { TERMINAL_ADAPTER, terminalAdapter };
