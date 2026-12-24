import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload } from "@seatd/protocol/pipe-interfaces-catalog";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { Match } from "./declarative-adapter.policy.ts";
import { Processes } from "./launched-processes.service.ts";
import type { Evidence } from "./pipe-evidence.service.ts";

/** How a program ended, as its launcher saw it. */
interface ProgramEnd {
  readonly at: number;
  readonly code: number;
  /** Whether both its outputs were read to their end. */
  readonly isComplete: boolean;
}
type AtEnd = (fields: Fields) => readonly Match[];
/** What is said of a program's end, and what the adapter's own facts of it could not say. */
interface Ending {
  readonly facts: readonly AdapterFact[];
  readonly unread?: string;
}

/** The facts of a program's life, each as the launcher gives it. */
const LIFE: readonly (readonly [string, Fields])[] = [
  ["processStarted", { process: "1", parent: null }],
  ["processExited", { process: "1", code: 0 }],
  ["outputClosed", { process: "1", isComplete: true }],
  ["launcherClosed", { isComplete: true }],
];

/**
 * What its launcher knows of a program an adapter only reads: when it started, and how and when it ended. The program's
 * output says none of that for certain. It is told where the catalog has all four facts for it.
 */
class LaunchedProgram {
  readonly #source: Evidence;
  readonly #atEnd: AtEnd;
  readonly #isTold: boolean;
  readonly #processes = new Processes();
  #start: { readonly process: string; readonly at: number } | undefined;

  constructor(source: Evidence, catalog: AdapterCatalog, atEnd: AtEnd) {
    this.#source = source;
    this.#atEnd = atEnd;
    this.#isTold =
      catalog.evidenceKinds.includes("process") &&
      LIFE.every(([name, payload]) => acceptsPayload(catalog.facts, name, payload));
  }

  started(process: string, at: number): readonly AdapterFact[] {
    this.#start = { process, at };
    return this.#tell([{ kind: "start", process, parent: null }]);
  }

  ended({ at, code, isComplete }: ProgramEnd): Ending {
    if (this.#start === undefined) {
      return { facts: [] };
    }
    const { process, at: startedAt } = this.#start;
    const known = this.#tell([
      { kind: "exit", process, code },
      { kind: "output", process, isComplete },
    ]);
    const own: AdapterFact[] = [];
    const unread: string[] = [];
    if (isComplete) {
      const parents = known.map(({ id }) => id);
      // The host's clock may have been set back while the program ran.
      const elapsedMs = Math.max(0, at - startedAt);
      for (const { name, payload, evidence } of this.#atEnd({ process, code, elapsedMs })) {
        // One the profile has wrong costs that one alone: the program has ended all the same.
        try {
          own.push(this.#source.fact(name, payload, { evidence, parents }));
        } catch (error) {
          unread.push(describeError(error));
        }
      }
    }
    const facts = [...known, ...own, ...this.#tell([{ kind: "close" }])];
    return { facts, ...(unread.length > 0 && { unread: unread.join("; ") }) };
  }

  #tell(events: readonly Parameters<Processes["record"]>[1][]): readonly AdapterFact[] {
    if (!this.#isTold) {
      return [];
    }
    return events.flatMap((event) => this.#processes.record(this.#source, event));
  }
}

export type { AtEnd, Ending, ProgramEnd };
export { LaunchedProgram };
