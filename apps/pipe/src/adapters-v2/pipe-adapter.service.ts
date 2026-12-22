import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload, isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeAdapter, PipeDriver, PipeObserver } from "./pipe-adapter.port.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import { Evidence } from "./pipe-evidence.service.ts";
import { Lines } from "./pipe-lines.policy.ts";
import { UnreadLines } from "./unread-lines.service.ts";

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
  evidence: Evidence | undefined;
  readonly unread = new UnreadLines();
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
    const evidence = new Evidence(generation, this.catalog);
    const next = this.factory(evidence);
    const retired = this.protocol?.retire?.() ?? [];
    this.lines = new Lines();
    this.generation = generation;
    this.protocol = next;
    this.evidence = evidence;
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
    const unread = this.unread.say();
    const result = { ...accepted([], facts), ...(unread !== undefined && { unread }) };
    if (output.isFinal === true && output.generation === this.generation && this.protocol !== undefined) {
      const retired = this.protocol.retire?.() ?? [];
      this.protocol = undefined;
      return { ...result, facts: [...facts, ...retired] };
    }
    return result;
  }
  observe(output: ProgramOutput): Promise<readonly AdapterFact[]> {
    const { protocol, lines } = this;
    if (protocol === undefined || output.generation !== this.generation) {
      return Promise.resolve([]);
    }
    const { skipped } = lines;
    const facts = lines.push(output.chunk, output.isFinal).flatMap((line) => this.read(protocol, line));
    if (lines.skipped > skipped) {
      this.unread.note("it was too long");
    }
    return Promise.resolve(facts);
  }
  /** One line the adapter cannot take costs that line alone: the program wrote it, and goes on. */
  read(protocol: Protocol, line: string): readonly AdapterFact[] {
    const { evidence } = this;
    if (evidence === undefined) {
      return [];
    }
    const made: AdapterFact[] = [];
    evidence.made = made;
    try {
      return protocol.line(line);
    } catch (error) {
      this.unread.note(describeError(error));
      // What it had established by then stands, and later facts may cite it.
      return made;
    } finally {
      evidence.made = undefined;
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
