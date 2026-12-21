import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";

/** The caller serializes events and delivers input to the named generation before advancing.
 * A returned write is dispatch intent. Only observed program evidence can establish entry. */
interface PipeDriver {
  initialize(generation: number): Promise<DriverResult>;
  act(action: DriverAction): Promise<DriverResult>;
  receive(output: ProgramOutput): Promise<DriverResult>;
  replace(generation: number): Promise<DriverResult>;
  close(): Promise<void>;
}
/** Receives program output, including native requests. No write or action capability. */
interface PipeObserver {
  observe(output: ProgramOutput): Promise<readonly AdapterFact[]>;
}
interface PipeAdapter {
  readonly catalog: AdapterCatalog;
  readonly driver: PipeDriver;
  readonly observers: readonly PipeObserver[];
}

export type { PipeAdapter, PipeDriver, PipeObserver };
