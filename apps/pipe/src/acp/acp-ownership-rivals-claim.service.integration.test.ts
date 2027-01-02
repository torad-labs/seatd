import { afterAll } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { defineRivalryScene } from "./_acp-ownership-rivals-sweep.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * `claim` scene of the competitor evidence-fault sweep (`acp-ownership-rivals.service.integration.test.ts`).
 */

afterAll(endOwned);
afterAll(sayWaits);

defineRivalryScene({
  rivalry: "claim",
  description: "one launch with a row bound to it and a row of another name waiting for it",
  host: process,
});
