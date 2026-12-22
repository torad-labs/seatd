import type { JsonObject } from "./json-value.types.ts";

/** Whether a managed session comes back. Its launch's `status` is about the current episode alone. */
interface ManagedRestore extends JsonObject {
  /** `armed`: it comes back if it is lost. `waiting`: it is to be started again. `ended`: it never comes back. */
  readonly state: "armed" | "waiting" | "ended";
  /** How often it was started since its owner last reported progress, the first start included. */
  readonly starts: number;
  /** A loss after this many starts ends it. */
  readonly limit: number;
  /** Why it waits, or why it ended. */
  readonly reason?: string;
}

export type { ManagedRestore };
