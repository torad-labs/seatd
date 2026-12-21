import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import {
  acceptsPayload,
  isAdapterCatalog,
  isCatalogFact,
  isObject,
} from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeAdapter, PipeDriver, PipeObserver } from "./pipe-adapter.port.ts";
import { refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import { framed, Lines } from "./pipe-lines.policy.ts";

type Child = Bun.Subprocess<"pipe", "pipe", "ignore">;
type Records = AsyncGenerator<unknown, void>;

async function* records(child: Child): Records {
  const lines = new Lines();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of child.stdout) {
    for (const line of lines.push(decoder.decode(chunk, { stream: true }))) {
      yield JSON.parse(line);
    }
  }
  throw new Error("adapter closed its output");
}
function isResult(
  value: unknown,
  catalog: AdapterCatalog,
  generation: number,
  retiring: number | undefined,
): value is DriverResult {
  if (!(isObject(value) && Array.isArray(value.facts) && Array.isArray(value.input))) {
    return false;
  }
  let inRetirement = retiring !== undefined && value.outcome === "accepted";
  for (const fact of value.facts) {
    if (!isCatalogFact(fact, catalog)) {
      return false;
    }
    if (fact.generation === generation) {
      inRetirement = false;
    } else if (!inRetirement || fact.generation !== retiring) {
      return false;
    }
  }
  if (
    !value.input.every(
      (line) => typeof line === "string" && line.endsWith("\n") && !line.slice(0, -1).includes("\n"),
    )
  ) {
    return false;
  }
  if (value.outcome === "refused") {
    return isName(value.reason) && value.input.length === 0;
  }
  return (
    value.outcome === "accepted" ||
    value.outcome === "entered" ||
    value.outcome === "applied" ||
    value.outcome === "uncertain"
  );
}
async function terminate(child: Child): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  await child.exited;
}
class Executable implements PipeDriver, PipeObserver {
  readonly child: Child;
  readonly catalog: AdapterCatalog;
  readonly replies: Records;
  generation = 0;
  sequence = 0;
  pending: number | undefined;
  readonly lifetime = new AbortController();
  constructor(child: Child, replies: Records, catalog: AdapterCatalog) {
    this.child = child;
    this.replies = replies;
    this.catalog = catalog;
  }
  async exchange(request: Fields, generation: number): Promise<DriverResult> {
    if (this.pending !== undefined || this.lifetime.signal.aborted) {
      throw new Error("adapter not available");
    }
    this.pending = this.sequence + 1;
    try {
      this.sequence += 1;
      const wire = framed({ ...request, generation, sequence: this.sequence });
      this.child.stdin.write(wire);
      await this.child.stdin.flush();
      const { value } = await this.replies.next();
      let retiring: number | undefined;
      if (request.kind === "replace") {
        retiring = this.generation;
      }
      if (
        !isObject(value) ||
        value.sequence !== this.sequence ||
        !isResult(value, this.catalog, generation, retiring)
      ) {
        throw new Error("invalid adapter response");
      }
      return value;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      this.pending = undefined;
    }
  }
  async bind(kind: string, generation: number): Promise<DriverResult> {
    if (!Number.isSafeInteger(generation) || generation <= this.generation) {
      return refused("invalid generation");
    }
    const result = await this.exchange({ kind }, generation);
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
  async close(): Promise<void> {
    this.lifetime.abort();
    await terminate(this.child);
  }
}
function signalOptions(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  if (signal === undefined) {
    return {};
  }
  return { signal };
}
async function executableAdapter(argv: readonly string[], signal?: AbortSignal): Promise<PipeAdapter> {
  signal?.throwIfAborted();
  const child = Bun.spawn([...argv], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: Object.fromEntries([["PATH", process.env.PATH ?? ""]]),
    ...signalOptions(signal),
  });
  const replies = records(child);
  try {
    const { value } = await replies.next();
    if (!isAdapterCatalog(value)) {
      throw new Error("expected adapter catalog first");
    }
    const driver = new Executable(child, replies, value);
    return {
      catalog: value,
      driver,
      observers: [{ observe: (output: ProgramOutput) => driver.observe(output) }],
    };
  } catch (error) {
    await terminate(child);
    throw error;
  }
}

export { executableAdapter };
