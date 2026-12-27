import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload, isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { DrawnLines } from "./drawn-lines.policy.ts";
import { type AtEnd, type Ending, LaunchedProgram, type ProgramEnd } from "./launched-program.service.ts";
import type { PipeAdapter, PipeDriver, PipeObserver, ReadProgram } from "./pipe-adapter.port.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import { Evidence } from "./pipe-evidence.service.ts";
import { Lines } from "./pipe-lines.policy.ts";
import { UnreadLines } from "./unread-lines.service.ts";

interface Protocol {
  act(action: DriverAction): DriverResult;
  line(line: string, stream?: ProgramOutput["stream"]): readonly AdapterFact[];
  retire?(): readonly AdapterFact[];
}
function accepted(input: readonly string[] = [], facts: readonly AdapterFact[] = []): DriverResult {
  return { input, facts, outcome: "accepted" };
}
function refused(reason: string): DriverResult {
  return { input: [], facts: [], outcome: "refused", reason };
}
/** An adapter that takes no action only reads its program, as whoever watches it does. */
function isReading({ actions }: AdapterCatalog): boolean {
  return Object.keys(actions).length === 0;
}
/** A line is of one output, whatever the other one says before it ends. */
function framers(catalog: AdapterCatalog): { readonly stdout: Lines; readonly stderr: Lines } {
  if (isReading(catalog)) {
    return { stdout: new DrawnLines(), stderr: new DrawnLines() };
  }
  return { stdout: new Lines(), stderr: new Lines() };
}
class LineDriver implements PipeDriver, PipeObserver {
  readonly catalog: AdapterCatalog;
  readonly factory: (source: Evidence) => Protocol;
  generation = 0;
  lines: ReturnType<typeof framers>;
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
    this.lines = framers(catalog);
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
    return Promise.resolve(this.bindNow(generation));
  }
  bindNow(generation: number): DriverResult {
    if (this.lifetime.signal.aborted || generation <= this.generation || !Number.isSafeInteger(generation)) {
      return refused("invalid generation");
    }
    const evidence = new Evidence(generation, this.catalog);
    const next = this.factory(evidence);
    const retired = this.retire();
    this.generation = generation;
    this.protocol = next;
    this.evidence = evidence;
    return accepted([], retired);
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
    if (output.isFinal === true && output.stream !== "stderr" && output.generation === this.generation) {
      return { ...result, facts: [...facts, ...this.retire()] };
    }
    return result;
  }
  /** Retire the protocol without interpreting a buffered line. Only EOF completes that line. */
  retire(): readonly AdapterFact[] {
    const { protocol } = this;
    this.protocol = undefined;
    this.lines = framers(this.catalog);
    return protocol?.retire?.() ?? [];
  }
  observe(output: ProgramOutput): Promise<readonly AdapterFact[]> {
    return Promise.resolve(this.decode(output));
  }
  private decode(output: ProgramOutput): readonly AdapterFact[] {
    const { protocol } = this;
    const lines = this.lines[output.stream ?? "stdout"];
    if (protocol === undefined || output.generation !== this.generation) {
      return [];
    }
    const { skipped } = lines;
    const facts = lines
      .push(output.chunk, output.isFinal)
      .flatMap((line) => this.read(protocol, line, output.stream));
    if (lines.skipped > skipped) {
      this.unread.note("it was too long");
    }
    return facts;
  }
  /** One line the adapter cannot take costs that line alone: the program wrote it, and goes on. */
  read(protocol: Protocol, line: string, stream?: ProgramOutput["stream"]): readonly AdapterFact[] {
    const { evidence } = this;
    if (evidence === undefined) {
      return [];
    }
    const made: AdapterFact[] = [];
    evidence.made = made;
    try {
      return protocol.line(line, stream);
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

function lineAdapter(
  catalog: AdapterCatalog,
  factory: (source: Evidence) => Protocol,
  {
    shouldReadStderr = false,
    atEnd = (): [] => [],
  }: { readonly shouldReadStderr?: boolean; readonly atEnd?: AtEnd } = {},
): LineAdapter {
  const driver = new LineDriver(catalog, factory);
  const adapter = {
    catalog,
    driver,
    observers: [
      { observe: (output: ProgramOutput): Promise<readonly AdapterFact[]> => driver.observe(output) },
    ],
  };
  if (!isReading(catalog)) {
    return adapter;
  }
  const reader = {
    shouldReadStderr,
    open(generation: number): ReadProgram {
      const one = new LineDriver(catalog, factory);
      one.bindNow(generation);
      if (one.evidence === undefined) {
        throw new Error(`invalid generation ${generation}`);
      }
      const program = new LaunchedProgram(one.evidence, catalog, atEnd);
      return {
        started: (process: string, at: number): readonly AdapterFact[] => program.started(process, at),
        receiveNow: (output: ProgramOutput): DriverResult => one.receiveNow(output),
        ended: (end: ProgramEnd): readonly AdapterFact[] => program.ended(end),
        closed: (isComplete: boolean): Ending => program.closed(isComplete),
      };
    },
  };
  return { ...adapter, reader };
}

export type { LineAdapter, Protocol };
export { accepted, lineAdapter, refused };
