import type { SeatName } from "#kernel/seat-name.ts";

type FleetOutcome =
  | { readonly kind: "completion" | "intervention" }
  | { readonly kind: "retry"; readonly attempt: number }
  | {
      readonly kind: "verifier";
      readonly result: "pass" | "fail";
      readonly checkExitCode?: number;
      readonly checkCommit?: string;
      readonly checkDigest?: string;
      readonly checkKey?: string;
    }
  | {
      readonly kind: "budget_exceeded";
      readonly tokens: number;
      readonly budgetTokens: number;
      readonly budgetKey: string;
    };

export interface FleetSignalsSink {
  onFleetOutcome(seat: SeatName, outcome: FleetOutcome): void;
}
