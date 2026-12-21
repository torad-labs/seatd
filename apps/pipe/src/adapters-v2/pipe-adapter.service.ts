import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload, isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeAdapter, PipeDriver, PipeObserver } from "./pipe-adapter.port.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import { Evidence } from "./pipe-evidence.service.ts";
import { Lines } from "./pipe-lines.policy.ts";

interface Protocol {
  act(action: DriverAction): DriverResult;
  line(line: string): readonly AdapterFact[];
  retire?(): readonly AdapterFact[];
}
function accepted(input: readonly string[] = [], facts: readonly AdapterFact[] = []): DriverResult {
  return { input, facts, outcome: "accepted" };
}
function refused(reason: string): DriverResult {
  return { input: [], facts: [], outcome: "refused", reason };
}
class LineDriver implements PipeDriver, PipeObserver {
  readonly catalog: AdapterCatalog;
  readonly factory: (source: Evidence) => Protocol;
  generation = 0;
  lines = new Lines();
  protocol: Protocol | undefined;
  readonly lifetime = new AbortController();
  constructor(catalog: AdapterCatalog, factory: (source: Evidence) => Protocol) {
    if (!isAdapterCatalog(catalog)) {
      throw new Error("invalid adapter catalog");
    }
    this.catalog = catalog;
    this.factory = factory;
  }
  initialize(generation: number): Promise<DriverResult> {
    if (this.generation !== 0) {
      return Promise.resolve(refused("already initialized"));
    }
    return this.bind(generation);
  }
  replace(generation: number): Promise<DriverResult> {
    if (this.generation === 0) {
      return Promise.resolve(refused("not initialized"));
    }
    return this.bind(generation);
  }
  bind(generation: number): Promise<DriverResult> {
    if (this.lifetime.signal.aborted || generation <= this.generation || !Number.isSafeInteger(generation)) {
      return Promise.resolve(refused("invalid generation"));
    }
    const next = this.factory(new Evidence(generation, this.catalog));
    const retired = this.protocol?.retire?.() ?? [];
    this.lines = new Lines();
    this.generation = generation;
    this.protocol = next;
    return Promise.resolve(accepted([], retired));
  }
  act(action: DriverAction): Promise<DriverResult> {
    const { name, payload, id, actor, generation } = action;
    if (
      this.protocol === undefined ||
      generation !== this.generation ||
      !isName(id) ||
      !isName(actor) ||
      !acceptsPayload(this.catalog.actions, name, payload)
    ) {
      return Promise.resolve(refused("action outside active catalog or generation"));
    }
    return Promise.resolve(this.protocol.act(action));
  }
  async receive(output: ProgramOutput): Promise<DriverResult> {
    const facts = await this.observe(output);
    if (output.isFinal === true && output.generation === this.generation && this.protocol !== undefined) {
      const retired = this.protocol.retire?.() ?? [];
      this.protocol = undefined;
      return accepted([], [...facts, ...retired]);
    }
    return accepted([], facts);
  }
  async observe(output: ProgramOutput): Promise<readonly AdapterFact[]> {
    const { protocol } = this;
    if (protocol === undefined || output.generation !== this.generation) {
      return [];
    }
    try {
      return this.lines.push(output.chunk, output.isFinal).flatMap((line) => protocol.line(line));
    } catch (error) {
      // Earlier lines may already have mutated state without publishing their facts.
      await this.close();
      throw error;
    }
  }
  close(): Promise<void> {
    this.lifetime.abort();
    this.protocol = undefined;
    return Promise.resolve();
  }
}
function lineAdapter(catalog: AdapterCatalog, factory: (source: Evidence) => Protocol): PipeAdapter {
  const driver = new LineDriver(catalog, factory);
  return { catalog, driver, observers: [{ observe: (output: ProgramOutput) => driver.observe(output) }] };
}

export type { Protocol };
export { accepted, lineAdapter, refused };
