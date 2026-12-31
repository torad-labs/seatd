import type { Fields, ProgramPlan, Ticket } from "@seatd/program/reactions";
import type { Binding } from "./reactions.types.ts";

interface Live {
  readonly binding: Binding;
  readonly source: string;
  readonly child: number;
  readonly attempt: number;
  readonly episode: string;
  readonly seat: string;
}

interface TerminalLive {
  readonly kind: "terminal";
  readonly seat: string;
  readonly episode: string;
  readonly binding: Binding;
  readonly cwd: string;
}

interface ServiceLive {
  readonly kind: "service";
  readonly serviceId: string;
  readonly revision: string;
  readonly ticketId: string;
  readonly binding: Binding;
  readonly endpointLive?: Live;
}

interface StreamLive {
  readonly kind: "daemon-stream";
  readonly source: string;
  readonly cursor: number;
  readonly watch?: string;
  readonly binding: Binding;
}

interface IsolateLive {
  readonly kind: "isolate";
  readonly launchKey: string;
  readonly profile: string;
  readonly epoch: number;
  readonly binding: Binding;
}

interface SubprogramLive {
  readonly kind: "subprogram";
  readonly launchKey: string;
  readonly binding: Binding;
}

type CapabilityLive =
  | (Live & { readonly kind: "pipe-tool" | "pipe-agent" | "transform-wasm" })
  | TerminalLive
  | ServiceLive
  | StreamLive
  | IsolateLive
  | SubprogramLive;

/** One tool whose stop was not confirmed, and what it may still hold. */
interface HeldTool {
  readonly tool: string;
  readonly seat?: string;
  /** The one run of the seat that was this tool, so a later occupant of the name is never mistaken for it. */
  readonly episode?: string;
  /** The exclusive environment the tool's lease and workspace lock are on. */
  readonly environmentId?: string;
  readonly workspace?: string;
}

/**
 * Stopping a run's tools failed after the run had closed. The run keeps its result; this says why
 * the stop failed and which tools may still hold a process, a lease or a workspace.
 */
interface CleanupFault {
  readonly reason: string;
  readonly at: number;
  readonly held: readonly HeldTool[];
  /** When a later cleanup stopped the tools and gave back what they held. */
  readonly recoveredAt?: number;
}

/**
 * The run had closed with `result`. Then `steps` of its own `onExit` were not confirmed, which is
 * the program's failure: the run ends as one, and this keeps what it had closed with. `reason` is
 * how the cleanup ended: the step's own error, or a failed stop of the tools that hid it.
 */
interface ExitFault {
  readonly result: "success" | "graduated";
  readonly steps: readonly string[];
  readonly reason: string;
}

interface LeaseFenceRecord {
  readonly environmentId: string;
  readonly leaseId: string;
  readonly generation: `seat_${number}`;
  readonly fence: number;
}

interface Lifetime {
  terminalSeat?: string;
  run: string;
  key: string;
  plan: ProgramPlan;
  subject: string;
  input?: Fields;
  started: number;
  ticket?: Ticket;
  live?: Live;
  capLives?: Readonly<Record<string, CapabilityLive>>;
  leaseBindings?: Readonly<Record<string, LeaseFenceRecord>>;
  activeEpoch?: number;
  cancelled?: true;
  settled?: true;
  isRetired?: boolean;
  isRetiring?: true;
  /** The run itself broke. A failed stop of its tools after it closed is `cleanupFault`. */
  fault?: string;
  cleanupFault?: CleanupFault;
  exitFault?: ExitFault;
}

export type {
  CapabilityLive,
  CleanupFault,
  ExitFault,
  HeldTool,
  IsolateLive,
  LeaseFenceRecord,
  Lifetime,
  Live,
  ServiceLive,
  StreamLive,
  SubprogramLive,
  TerminalLive,
};
