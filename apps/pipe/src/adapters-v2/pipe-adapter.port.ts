import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { Ending, ProgramEnd } from "./launched-program.service.ts";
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
/** One program that is only read. Its launcher tells of its start and its end, and each answer is there at once. */
interface ReadProgram {
  started(process: string, at: number): readonly AdapterFact[];
  receiveNow(output: ProgramOutput): DriverResult;
  /** Told once both outputs have ended. */
  ended(end: ProgramEnd): readonly AdapterFact[];
  /** Told when the launch is over, of the program that started last: a launch that is tried again has more than one. */
  closed(isComplete: boolean): Ending;
}
/** Reads programs for an adapter that takes no action. It never writes to one. */
interface PipeReader {
  /** Whether it is given stderr too. That output then ends first: the end of stdout ends the program. */
  readonly shouldReadStderr: boolean;
  /** Reads one program. Another may still be read beside it, as while a launch replaces the first. */
  open(generation: number): ReadProgram;
}
interface PipeAdapter {
  readonly catalog: AdapterCatalog;
  /** There when it only reads the program, which then needs nobody between it and its caller. */
  readonly reader?: PipeReader;
  readonly driver: PipeDriver;
  readonly observers: readonly PipeObserver[];
}

export type { PipeAdapter, PipeDriver, PipeObserver, PipeReader, ReadProgram };
