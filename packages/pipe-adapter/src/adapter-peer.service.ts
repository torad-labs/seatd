import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { Run } from "./adapter-run.service.ts";
import type { ActionOutcome, AdapterAction, AdapterDefinition, AdapterReply } from "./pipe-adapter.types.ts";

/*
 * The adapter's side of the executable protocol: one numbered request in, one answer out. It owns what every adapter
 * would otherwise write again: whole lines out of chunks, a fact's id, generation and revision, and keeping the last
 * facts of a program that was replaced before the first of the one that took its place.
 */

function isAction(value: unknown): value is Fields & AdapterAction {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.actor === "string" &&
    typeof value.name === "string" &&
    isObject(value.payload)
  );
}

async function act(run: Run, action: AdapterAction): Promise<ActionOutcome> {
  if (run.reader.act === undefined) {
    return { outcome: "refused", reason: "this adapter takes no actions" };
  }
  const outcome = (await run.reader.act(action)) ?? { outcome: "accepted" };
  if (outcome.outcome === "refused") {
    // A refusal reaches the program in no part, whatever was written before it was decided.
    run.input = [];
  }
  return outcome;
}

class AdapterPeer {
  readonly #definition: AdapterDefinition;
  readonly #note: (words: string) => void;
  #run: Run | undefined;

  /** `note` is told of each line the adapter could not read. */
  constructor(definition: AdapterDefinition, note: (words: string) => void) {
    if (!isAdapterCatalog(definition.catalog)) {
      throw new Error("the adapter's catalog is not one seatd takes");
    }
    this.#definition = definition;
    this.#note = note;
  }

  async answer(request: unknown): Promise<AdapterReply> {
    if (
      !isObject(request) ||
      typeof request.sequence !== "number" ||
      typeof request.generation !== "number"
    ) {
      throw new Error("expected a numbered request");
    }
    const { sequence, generation, kind } = request;
    if (kind === "initialize" || kind === "replace") {
      const retired = this.#retired();
      this.#run = new Run(this.#definition, generation);
      const { facts, input } = this.#run.taken();
      return { sequence, facts: [...retired, ...facts], input, outcome: "accepted" };
    }
    const run = this.#run;
    if (run?.generation !== generation) {
      throw new Error("a request for a program that is not running");
    }
    if (kind === "action" && isAction(request.action)) {
      const outcome = await act(run, request.action);
      return { sequence, ...run.taken(), ...outcome };
    }
    if (kind === "output" && typeof request.chunk === "string") {
      this.#read(run, { chunk: request.chunk, isFinal: request.isFinal === true });
      return { sequence, ...run.taken(), outcome: "accepted" };
    }
    throw new Error(`unknown request: ${String(kind)}`);
  }

  #read(run: Run, output: { readonly chunk: string; readonly isFinal: boolean }): void {
    for (const line of run.linesOf(output.chunk, output.isFinal)) {
      try {
        run.whole(() => run.reader.line?.(line));
      } catch (error) {
        let words = "it threw something that is not an error";
        if (error instanceof Error) {
          words = error.message;
        }
        this.#note(`a line was not read: ${words}`);
      }
    }
    if (output.isFinal) {
      run.retire();
    }
  }

  #retired(): readonly AdapterFact[] {
    this.#run?.retire();
    return this.#run?.taken().facts ?? [];
  }
}

export { AdapterPeer };
