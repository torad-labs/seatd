import { afterAll } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { defineRivalryScene } from "./_acp-ownership-rivals-sweep.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * `reuse` scene of the competitor evidence-fault sweep (`acp-ownership-rivals.service.integration.test.ts`).
 */

afterAll(endOwned);
afterAll(sayWaits);

defineRivalryScene({
  rivalry: "reuse",
  description: "a call id used again while its first use's row is bound to that use's command",
  host: process,
});
