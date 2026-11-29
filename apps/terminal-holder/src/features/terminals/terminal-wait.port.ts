/** Sampled input interest, never an inference about a sleeping program's intent. */
export interface TerminalWaitObservation {
  readonly sampledAt: number;
  readonly cpuTicks: number | null;
  readonly hasTerminalInputWait: boolean;
  readonly reason: string;
}
