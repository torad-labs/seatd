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
    const retired = this.retire();
    this.generation = generation;
    this.protocol = next;
    this.evidence = evidence;
    return Promise.resolve(accepted([], retired));
  }
  act(action: DriverAction): Promise<DriverResult> {
    return Promise.resolve(this.actNow(action));
  }
  actNow(action: DriverAction): DriverResult {
    const { name, payload, id, actor, generation } = action;
    if (
      this.protocol === undefined ||
      generation !== this.generation ||
      !isName(id) ||
      !isName(actor) ||
      !acceptsPayload(this.catalog.actions, name, payload)
    ) {
      return refused("action outside active catalog or generation");
    }
    return this.protocol.act(action);
  }
  receive(output: ProgramOutput): Promise<DriverResult> {
    return Promise.resolve(this.receiveNow(output));
  }
  receiveNow(output: ProgramOutput): DriverResult {
    const facts = this.decode(output);
    const unread = this.unread.say();
    const result = { ...accepted([], facts), ...(unread !== undefined && { unread }) };
    if (output.isFinal === true && output.generation === this.generation) {
      return { ...result, facts: [...facts, ...this.retire()] };
    }
    return result;
  }
  /** Retire the protocol without interpreting a buffered line. Only EOF completes that line. */
  retire(): readonly AdapterFact[] {
    const { protocol } = this;
    this.protocol = undefined;
    this.lines = new Lines();
    return protocol?.retire?.() ?? [];
  }
  observe(output: ProgramOutput): Promise<readonly AdapterFact[]> {
    return Promise.resolve(this.decode(output));
  }
  private decode(output: ProgramOutput): readonly AdapterFact[] {
    const { protocol, lines } = this;
    if (protocol === undefined || output.generation !== this.generation) {
      return [];
    }
    const { skipped } = lines;
    const facts = lines.push(output.chunk, output.isFinal).flatMap((line) => this.read(protocol, line));
    if (lines.skipped > skipped) {
      this.unread.note("it was too long");
    }
    return facts;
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
interface LineAdapter extends PipeAdapter {
  readonly driver: LineDriver;
}

function lineAdapter(catalog: AdapterCatalog, factory: (source: Evidence) => Protocol): LineAdapter {
  const driver = new LineDriver(catalog, factory);
  return { catalog, driver, observers: [{ observe: (output: ProgramOutput) => driver.observe(output) }] };
}

export type { LineAdapter, Protocol };
export { accepted, lineAdapter, refused };
