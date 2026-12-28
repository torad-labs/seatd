import type { ProgramPlan, Ticket } from "@seatd/program/reactions";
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
  fault?: string;
}

export type {
  CapabilityLive,
  IsolateLive,
  LeaseFenceRecord,
  Lifetime,
  Live,
  ServiceLive,
  StreamLive,
  SubprogramLive,
  TerminalLive,
};
