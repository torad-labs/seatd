import type { AdapterCatalog, EvidenceKind } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeCatalogFrameBody } from "@seatd/protocol/pipe-stream-v2.types";

const EVERY_KIND: readonly EvidenceKind[] = ["protocol", "transcript", "process", "read", "inferred"];

/** The catalog a journal's facts are to be read by. Journals from before it said its revision take it from a fact. */
function catalogOfFrame(frame: PipeCatalogFrameBody, revisionOfFact?: string): AdapterCatalog {
  const { adapter, interfaces, facts, actions, catalogRev, revision, evidenceKinds } = frame;
  const catalog = {
    adapter,
    interfaces,
    facts,
    actions,
    revision: revision ?? revisionOfFact ?? String(catalogRev),
    evidenceKinds: evidenceKinds ?? EVERY_KIND,
  };
  if (!isAdapterCatalog(catalog)) {
    throw new Error("invalid recorded catalog");
  }
  return catalog;
}

export { catalogOfFrame };
