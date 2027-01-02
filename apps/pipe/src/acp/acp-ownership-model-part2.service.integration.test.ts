import { afterAll } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { defineLanePart, LANES } from "./_acp-ownership-model-lanes.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * Runs 20-39 of every lane of the generated ownership model: the same runs and invariants as
 * `acp-ownership-model.service.integration.test.ts`, in a file of its own so the suite can cut the slowest file.
 */

afterAll(endOwned);
afterAll(sayWaits);

for (const lane of LANES) {
  defineLanePart(lane, 1, process);
}
