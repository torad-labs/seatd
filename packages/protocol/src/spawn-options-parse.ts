import type { JsonObject } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { parseSeatClassification, type SeatClassificationInput } from "./seat-classification.ts";
import { parseSeatPlacement, type SeatPlacement } from "./seat-placement.ts";
import { parseSpawnOptions, type SpawnOptions } from "./spawn-options.ts";

/** Combines spawn options, placement, and classification parsing for `parseSpawn`. */
function parseOptionsAndPlacement(
  present: JsonObject,
): ParseResult<SpawnOptions & SeatPlacement & SeatClassificationInput> {
  const options = parseSpawnOptions(present);
  if (!options.ok) {
    return options;
  }
  const placement = parseSeatPlacement(present);
  if (!placement.ok) {
    return placement;
  }
  const classification = parseSeatClassification(present);
  if (!classification.ok) {
    return classification;
  }
  return ok({ ...options.value, ...placement.value, ...classification.value });
}

export { parseOptionsAndPlacement };
