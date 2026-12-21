import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";

interface DriverAction {
  readonly generation: number;
  readonly id: string;
  readonly actor: string;
  readonly name: string;
  readonly payload: Fields;
}
interface ProgramOutput {
  readonly generation: number;
  readonly chunk: string;
  readonly isFinal?: boolean;
}
interface DriverResult {
  readonly facts: readonly AdapterFact[];
  readonly input: readonly string[];
  readonly outcome: "accepted" | "entered" | "applied" | "uncertain" | "refused";
  readonly reason?: string;
}

export type { DriverAction, DriverResult, ProgramOutput };
