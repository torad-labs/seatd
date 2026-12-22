import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import type { AdapterDefinition, FactOptions, ProgramReader, ProgramRun } from "./pipe-adapter.types.ts";

const CARRIAGE_RETURN = /\r$/u;

/** One generation of the program, with what its reader has said since the last answer. */
class Run implements ProgramRun {
  readonly generation: number;
  readonly reader: ProgramReader;
  facts: AdapterFact[] = [];
  input: string[] = [];
  readonly #catalog: AdapterCatalog;
  #sequence = 0;
  #rest = "";
  #isRetired: boolean;

  constructor(definition: AdapterDefinition, generation: number) {
    this.generation = generation;
    this.#isRetired = false;
    this.#catalog = definition.catalog;
    this.reader = definition.open(this);
  }

  fact(name: string, payload: Fields, options: FactOptions = {}): string {
    this.#sequence += 1;
    const fact = {
      id: `${this.generation}.${this.#sequence}`,
      generation: this.generation,
      revision: this.#catalog.revision,
      name,
      payload,
      parents: options.parents ?? [],
      evidence: options.evidence ?? "protocol",
    };
    if (!isCatalogFact(fact, this.#catalog)) {
      throw new Error(`the catalog does not allow the fact "${name}" with this payload or evidence`);
    }
    this.facts.push(fact);
    return fact.id;
  }

  write(value: unknown): void {
    let line = value;
    if (typeof line !== "string") {
      line = JSON.stringify(value);
    }
    if (typeof line !== "string" || line.includes("\n")) {
      throw new Error("the program takes one line at a time");
    }
    this.input.push(`${line}\n`);
  }

  /** Runs one step. One that throws has said and written nothing. */
  whole(step: () => void): void {
    const facts = this.facts.length;
    const input = this.input.length;
    try {
      step();
    } catch (error) {
      this.facts.length = facts;
      this.input.length = input;
      throw error;
    }
  }

  /** The program ends once, whether its output ended first or another took its place. */
  retire(): void {
    if (!this.#isRetired) {
      this.#isRetired = true;
      this.reader.retire?.();
    }
  }

  linesOf(chunk: string, isFinal: boolean): string[] {
    const lines = `${this.#rest}${chunk}`.split("\n");
    this.#rest = lines.pop() ?? "";
    if (isFinal && this.#rest.length > 0) {
      lines.push(this.#rest);
      this.#rest = "";
    }
    return lines.map((line) => line.replace(CARRIAGE_RETURN, ""));
  }

  /** What was said since the last answer, which it is said once. */
  taken(): { facts: AdapterFact[]; input: string[] } {
    const { facts, input } = this;
    this.facts = [];
    this.input = [];
    return { facts, input };
  }
}

export { Run };
