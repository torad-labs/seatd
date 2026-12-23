import type {
  AdapterCatalog,
  AdapterFact,
  EvidenceKind,
  Fields,
} from "@seatd/protocol/pipe-interfaces.types";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";

/** How much of a payload no fact may have is repeated in the reason. */
const SAID_CHARS = 200;

class Evidence {
  readonly generation: number;
  readonly catalog: AdapterCatalog;
  sequence = 0;
  /** The facts made from the line being read, kept by a reader that goes on when the rest of it is unreadable. */
  made: AdapterFact[] | undefined;
  constructor(generation: number, catalog: AdapterCatalog) {
    this.generation = generation;
    this.catalog = catalog;
  }
  fact(
    name: string,
    payload: Fields,
    options: { parents?: readonly string[]; evidence?: EvidenceKind } = {},
  ): AdapterFact {
    this.sequence += 1;
    const fact = {
      id: `${this.generation}.${this.sequence}`,
      generation: this.generation,
      revision: this.catalog.revision,
      name,
      payload,
      parents: options.parents ?? [],
      evidence: options.evidence ?? "protocol",
    };
    if (!isCatalogFact(fact, this.catalog)) {
      const given = JSON.stringify(payload).slice(0, SAID_CHARS);
      throw new Error(`the fact "${name}" cannot be ${given}`);
    }
    this.made?.push(fact);
    return fact;
  }
}

export { Evidence };
