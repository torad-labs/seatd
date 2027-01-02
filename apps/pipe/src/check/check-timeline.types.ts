import type { JsonRecord } from "../acp/acp-json.types.ts";

/*
 * What a check run saw, in one timeline: every line the check (standing in for Desktop) wrote to the translator,
 * every line the translator wrote back, every line between the translator and the agent, every record of the
 * agent's transcript, and each look the check took at the run's processes, each with the time it was written or first seen. A run's questions are answered from this
 * alone (`check-questions.policy.ts`), so a kept record can be answered again later without the agent.
 */

/**
 * Where a line was seen: Desktop's side of the translator, the agent's side of it, the agent's transcript, the
 * translator's own interaction witness (`check-interaction-record.policy.ts`), which the agent never writes, or a look
 * at the run's processes, which records the command looked for (`command`) and how many ran it (`running`).
 */
type ObservationSource =
  | "desktopIn"
  | "desktopOut"
  | "toAgent"
  | "fromAgent"
  | "transcript"
  | "driver"
  | "processes";

interface Observation {
  /** Milliseconds since the epoch, from the clock of the process that saw the line. */
  readonly at: number;
  readonly source: ObservationSource;
  readonly record: JsonRecord;
}

/** A message the check sent as Desktop, and the words that find it again in every record. */
interface SentMessage {
  /** What the report calls it, such as "the later message". */
  readonly label: string;
  readonly uuid: string;
  /** Unique to this message; the agent's records of it hold it. */
  readonly marker: string;
  /** The word the message asks the agent to reply with. */
  readonly reply: string;
}

/** A control request the check sent as Desktop. */
interface SentRequest {
  readonly label: string;
  readonly requestId: string;
}

export type { Observation, ObservationSource, SentMessage, SentRequest };
