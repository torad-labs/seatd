import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload, isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeAdapter, PipeDriver } from "../pipe-adapter.port.ts";
import { accepted, refused } from "../pipe-adapter.service.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "../pipe-adapter.types.ts";
import { Evidence } from "../pipe-evidence.service.ts";
import type { ConnectionOptions } from "./rpc-entities.service.ts";
import { type ProcessEvent, Processes } from "./rpc-process.service.ts";
import type { Lifetime, Session } from "./rpc-session.service.ts";

interface RpcAdapter extends PipeAdapter {
  // Host observations are separate from the untrusted protocol stream.
  process(generation: number, event: ProcessEvent): readonly AdapterFact[];
  transcript(output: ProgramOutput & { session: string }): readonly AdapterFact[];
  // The host settled both ACP and transcript readers for this specific turn.
  settled(generation: number, turn: string): DriverResult;
}
type Factory = (source: Evidence, life: Lifetime) => Session;
class Driver implements PipeDriver {
  readonly life: Lifetime;
  readonly factory: Factory;
  readonly catalog: AdapterCatalog;
  current: Session | undefined;
  readonly lifetime = new AbortController();
  constructor(options: ConnectionOptions, catalog: AdapterCatalog, factory: Factory) {
    if (!(isName(options.owner) && isName(options.cwd) && isAdapterCatalog(catalog))) {
      throw new Error("invalid adapter options");
    }
    this.life = { options, processes: new Processes(), returned: [], hasLost: false };
    this.catalog = catalog;
    this.factory = factory;
  }
  initialize(generation: number): Promise<DriverResult> {
    return Promise.resolve(this.bind(generation, false));
  }
  replace(generation: number): Promise<DriverResult> {
    return Promise.resolve(this.bind(generation, true));
  }
  bind(generation: number, isReplacement: boolean): DriverResult {
    if (
      this.lifetime.signal.aborted ||
      this.life.processes.lifetime.signal.aborted ||
      isReplacement !== (this.current !== undefined) ||
      !Number.isSafeInteger(generation) ||
      generation <= (this.current?.source.generation ?? 0)
    ) {
      return refused("invalid generation");
    }
    const retired = this.current?.retire() ?? [];
    const next = this.factory(new Evidence(generation, this.catalog), this.life);
    this.current = next;
    for (const row of this.life.returned.splice(0)) {
      next.enqueue(row);
    }
    next.initialize();
    const result = next.take();
    return accepted(result.input, [...retired, ...result.facts]);
  }
  live(generation: number): Session | undefined {
    if (
      !this.lifetime.signal.aborted &&
      this.current?.source.generation === generation &&
      !this.current.state.isRetired
    ) {
      return this.current;
    }
    return undefined;
  }
  act(action: DriverAction): Promise<DriverResult> {
    const session = this.live(action.generation);
    if (
      session === undefined ||
      action.id.trim().length === 0 ||
      action.actor.trim().length === 0 ||
      !acceptsPayload(this.catalog.actions, action.name, action.payload)
    ) {
      return Promise.resolve(refused("action outside catalog or generation"));
    }
    return Promise.resolve(session.act(action));
  }
  async receive(output: ProgramOutput, isDriving = true): Promise<DriverResult> {
    try {
      return this.live(output.generation)?.receive(output, isDriving) ?? accepted();
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  process(generation: number, event: ProcessEvent): readonly AdapterFact[] {
    const session = this.live(generation);
    if (session === undefined) {
      return [];
    }
    const facts = this.life.processes.record(session.source, event);
    if (event.kind === "close" && facts.length > 0) {
      return [...session.retire(), ...facts];
    }
    return facts;
  }
  transcript(output: ProgramOutput & { session: string }): readonly AdapterFact[] {
    const session = this.live(output.generation);
    if (session === undefined) {
      return [];
    }
    if (session.session !== output.session) {
      return [];
    }
    session.transcript?.(output);
    return session.events.facts.splice(0);
  }
  close(): Promise<void> {
    this.lifetime.abort();
    this.current = undefined;
    return Promise.resolve();
  }
}
function rpcAdapter(options: ConnectionOptions, catalog: AdapterCatalog, factory: Factory): RpcAdapter {
  const driver = new Driver(options, catalog, factory);
  return {
    catalog,
    driver,
    process: (generation: number, event: ProcessEvent) => driver.process(generation, event),
    transcript: (output: ProgramOutput & { session: string }) => driver.transcript(output),
    settled(generation: number, turn: string): DriverResult {
      const session = driver.live(generation);
      if (session?.settled === undefined || session.events.active?.turn !== turn) {
        return refused("stale turn");
      }
      session.settled(turn);
      session.pump();
      return session.take();
    },
    observers: [
      {
        observe: (output: ProgramOutput) => driver.receive(output, false).then((reply) => reply.facts),
      },
    ],
  };
}

export type { RpcAdapter };
export { rpcAdapter };
