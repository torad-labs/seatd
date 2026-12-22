import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import {
  acceptsPayload,
  isAdapterCatalog,
  isAdapterFact,
  isCatalogFact,
} from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { type HelperOptions, HelperProcess } from "./helper-process.adapter.ts";
import type { PipeAdapter, PipeDriver, PipeObserver } from "./pipe-adapter.port.ts";
import { refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import { UnreadLines } from "./unread-lines.service.ts";

const OUTCOMES: ReadonlySet<unknown> = new Set(["accepted", "entered", "applied", "uncertain", "refused"]);

/** Whether each fact is of the generation asked about, but for those of the one it replaces, which come first. */
function areInOrder(
  facts: readonly AdapterFact[],
  generation: number,
  retiring: number | undefined,
): boolean {
  let isRetiring = retiring !== undefined;
  return facts.every((fact) => {
    if (fact.generation === generation) {
      isRetiring = false;
      return true;
    }
    return isRetiring && fact.generation === retiring;
  });
}

function isInput(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (line) => typeof line === "string" && line.endsWith("\n") && !line.slice(0, -1).includes("\n"),
    )
  );
}

function isOutcome(value: unknown): value is DriverResult["outcome"] {
  return OUTCOMES.has(value);
}

class Executable implements PipeDriver, PipeObserver {
  readonly helper: HelperProcess;
  readonly catalog: AdapterCatalog;
  readonly unread = new UnreadLines("facts");
  generation = 0;

  constructor(helper: HelperProcess, catalog: AdapterCatalog) {
    this.helper = helper;
    this.catalog = catalog;
  }

  resultOf(value: Fields, generation: number, retiring: number | undefined): DriverResult {
    const { facts, input, outcome, reason } = value;
    if (!(Array.isArray(facts) && facts.every(isAdapterFact) && isInput(input) && isOutcome(outcome))) {
      throw new Error("invalid adapter response");
    }
    if (!areInOrder(facts, generation, retiring) || (outcome === "refused" && input.length > 0)) {
      throw new Error("invalid adapter response");
    }
    if (outcome === "refused" && !isName(reason)) {
      throw new Error("invalid adapter response");
    }
    const known = facts.filter((fact) => {
      const { name } = fact;
      const isKnown = isCatalogFact(fact, this.catalog);
      if (!isKnown) {
        this.unread.note(`"${name}" is not a fact its catalog declares`);
      }
      return isKnown;
    });
    const unread = this.unread.say();
    return {
      facts: known,
      input,
      outcome,
      ...(isName(reason) && { reason }),
      ...(unread !== undefined && { unread }),
    };
  }

  exchange(request: Fields, generation: number, retiring?: number): Promise<DriverResult> {
    return this.helper.exchange({ ...request, generation }, (value) =>
      this.resultOf(value, generation, retiring),
    );
  }

  async bind(kind: "initialize" | "replace", generation: number): Promise<DriverResult> {
    if (!Number.isSafeInteger(generation) || generation <= this.generation) {
      return refused("invalid generation");
    }
    let retiring: number | undefined;
    if (kind === "replace") {
      retiring = this.generation;
    }
    const result = await this.exchange({ kind }, generation, retiring);
    if (result.outcome === "accepted") {
      this.generation = generation;
    }
    return result;
  }

  initialize(generation: number): Promise<DriverResult> {
    if (this.generation !== 0) {
      return Promise.resolve(refused("already initialized"));
    }
    return this.bind("initialize", generation);
  }

  replace(generation: number): Promise<DriverResult> {
    if (this.generation === 0) {
      return Promise.resolve(refused("not initialized"));
    }
    return this.bind("replace", generation);
  }

  act(action: DriverAction): Promise<DriverResult> {
    if (
      this.generation === 0 ||
      this.generation !== action.generation ||
      !isName(action.id) ||
      !isName(action.actor) ||
      !acceptsPayload(this.catalog.actions, action.name, action.payload)
    ) {
      return Promise.resolve(refused("invalid action or generation"));
    }
    return this.exchange({ kind: "action", action }, this.generation);
  }

  receive(output: ProgramOutput): Promise<DriverResult> {
    if (this.generation === 0 || output.generation !== this.generation) {
      return Promise.resolve(refused("inactive generation"));
    }
    return this.exchange(
      { kind: "output", chunk: output.chunk, isFinal: output.isFinal ?? false },
      this.generation,
    );
  }

  async observe(output: ProgramOutput): Promise<readonly AdapterFact[]> {
    if (output.generation !== this.generation) {
      return [];
    }
    const result = await this.receive(output);
    if (result.input.length > 0 || result.outcome !== "accepted") {
      throw new Error("observer needs an active driver");
    }
    return result.facts;
  }

  close(): Promise<void> {
    return this.helper.close();
  }
}

async function executableAdapter(options: Omit<HelperOptions, "what">): Promise<PipeAdapter> {
  const helper = new HelperProcess({ ...options, what: "adapter" });
  const catalog = await helper.introduction((value) => {
    if (!isAdapterCatalog(value)) {
      throw new Error("expected adapter catalog first");
    }
    return value;
  });
  const driver = new Executable(helper, catalog);
  return { catalog, driver, observers: [{ observe: (output: ProgramOutput) => driver.observe(output) }] };
}

export { executableAdapter };
