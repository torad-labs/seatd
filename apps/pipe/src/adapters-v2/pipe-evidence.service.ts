import type {
  AdapterCatalog,
  AdapterFact,
  EvidenceKind,
  Fields,
} from "@seatd/protocol/pipe-interfaces.types";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";

class Evidence {
  readonly generation: number;
  readonly catalog: AdapterCatalog;
  sequence = 0;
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
      throw new Error(`fact outside catalog: ${name}`);
    }
    return fact;
  }
}

export { Evidence };
