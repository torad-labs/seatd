import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { accepted, lineAdapter } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import { framed, recordOf } from "./pipe-lines.policy.ts";

function jsonlAdapter(catalog: AdapterCatalog, field: string): PipeAdapter {
  if (!isName(field)) {
    throw new Error("missing JSONL name field");
  }
  return lineAdapter(catalog, (source) => ({
    act(action: DriverAction): DriverResult {
      return accepted([framed({ ...action.payload, [field]: action.name })]);
    },
    line(line: string): readonly AdapterFact[] {
      const payload = recordOf(line);
      const name = payload?.[field];
      if (payload === undefined || !isName(name) || !acceptsPayload(catalog.facts, name, payload)) {
        return [];
      }
      return [source.fact(name, payload)];
    },
  }));
}

export { jsonlAdapter };
