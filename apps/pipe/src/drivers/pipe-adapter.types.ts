import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";

interface DriverAction {
  readonly generation: number;
  readonly id: string;
  readonly actor: string;
  // An exact, preapproved decision retains its delivery sender's action namespace.
  readonly deliveredBy?: string;
  readonly name: string;
  readonly payload: Fields;
}
interface ProgramOutput {
  readonly generation: number;
  readonly chunk: string;
  /** Which output it is of: stdout when not said. */
  readonly stream?: "stdout" | "stderr";
  readonly isFinal?: boolean;
}
interface DriverResult {
  readonly facts: readonly AdapterFact[];
  readonly input: readonly string[];
  readonly outcome: "accepted" | "entered" | "applied" | "uncertain" | "refused";
  readonly reason?: string;
  /** What the adapter could not make sense of, when it is worth saying. The program is no worse for it. */
  readonly unread?: string;
}

export type { DriverAction, DriverResult, ProgramOutput };
