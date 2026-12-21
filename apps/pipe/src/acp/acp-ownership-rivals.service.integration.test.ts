import { afterAll } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { defineRivalryScene } from "./_acp-ownership-rivals-sweep.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * Competitor evidence-fault sweep (`_acp-ownership-rivals-scene.ts`) for `duplicate` on the translator that held the
 * session when connections were lost; the resumed half, `claim`, and `reuse` run in their sibling files so CI shards
 * can balance them across workers without running 18 simultaneous process stages in one file.
 */

afterAll(endOwned);
afterAll(sayWaits);

defineRivalryScene({
  rivalry: "duplicate",
  asker: "held",
  description: "a row id that two folders of one session record, each bound to a running command of its own",
  host: process,
});
