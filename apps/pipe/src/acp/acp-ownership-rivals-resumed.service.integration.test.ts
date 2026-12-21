import { afterAll } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { defineRivalryScene } from "./_acp-ownership-rivals-sweep.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * Resumed-translator half of the `duplicate` competitor evidence-fault sweep (`acp-ownership-rivals.service.integration.test.ts`).
 */

afterAll(endOwned);
afterAll(sayWaits);

defineRivalryScene({
  rivalry: "duplicate",
  asker: "resumed",
  description: "a row id that two folders of one session record, each bound to a running command of its own",
  host: process,
});
