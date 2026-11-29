export interface TerminalWaitObservation {
  readonly sampledAt: number;
  readonly cpuTicks: number | null;
  readonly hasTerminalInputWait: boolean;
  readonly reason: string;
}

export interface TerminalWaitRequest {
  readonly id: number;
  readonly pid: number;
  readonly startIdentity: string;
  readonly cpuTicks: number;
}
