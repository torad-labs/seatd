import type {
  AdapterCatalog,
  AdapterFact,
  EvidenceKind,
  Fields,
} from "@seatd/protocol/pipe-interfaces.types";

/** One action a client was allowed to send, for the program that runs now. */
interface AdapterAction {
  readonly id: string;
  readonly actor: string;
  /** Who delivered an exact, preapproved decision, when that is not its actor. */
  readonly deliveredBy?: string;
  readonly name: string;
  readonly payload: Fields;
}

/**
 * What became of an action. `accepted` says it was written and nothing more: only what the program shows can say it
 * entered, as an `input` fact.
 */
type ActionOutcome =
  | { readonly outcome: "accepted" | "entered" | "applied" | "uncertain" }
  | { readonly outcome: "refused"; readonly reason: string };

interface FactOptions {
  /** Ids of the facts this one follows from, as `fact` returned them. */
  readonly parents?: readonly string[];
  /** `protocol` unless said: how the adapter knows. */
  readonly evidence?: EvidenceKind;
}

/** One run of the program. A new one, with a new generation, takes its place when the program is replaced. */
interface ProgramRun {
  readonly generation: number;
  /** Says something the catalog declares, and gives its id. It throws when the catalog does not allow it. */
  fact(name: string, payload: Fields, options?: FactOptions): string;
  /** Sends the program one line: a string as it is, anything else as JSON. */
  write(value: unknown): void;
}

/** How the adapter reads one run. Every method may be left out. */
interface ProgramReader {
  /** A whole line the program wrote, without its newline. An error here passes over this line and no other. */
  line?(line: string): void;
  /** Answers with what became of it; nothing means it was accepted. */
  act?(action: AdapterAction): ActionOutcome | undefined | Promise<ActionOutcome | undefined>;
  /** The program ended or was replaced: settle what is still open. */
  retire?(): void;
}

interface AdapterDefinition {
  readonly catalog: AdapterCatalog;
  open(run: ProgramRun): ProgramReader;
}

/** What the runner answers each request with, as `docs/pipe-adapters-v2.md` has it. */
interface AdapterReply {
  readonly sequence: number;
  readonly facts: readonly AdapterFact[];
  readonly input: readonly string[];
  readonly outcome: ActionOutcome["outcome"];
  readonly reason?: string;
}

export type {
  ActionOutcome,
  AdapterAction,
  AdapterDefinition,
  AdapterReply,
  FactOptions,
  ProgramReader,
  ProgramRun,
};
