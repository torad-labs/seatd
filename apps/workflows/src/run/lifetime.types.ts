import type { ReactionPlan, Ticket } from "@seatd/workflow/reactions";
import type { Binding } from "./reactions.types.ts";

interface Live {
  readonly binding: Binding;
  readonly source: string;
  readonly child: number;
  readonly attempt: number;
  readonly episode: string;
  readonly seat: string;
}

interface Lifetime {
  run: string;
  key: string;
  plan: ReactionPlan;
  subject: string;
  started: number;
  ticket?: Ticket;
  live?: Live;
  cancelled?: true;
  settled?: true;
  fault?: string;
}

export type { Lifetime, Live };
