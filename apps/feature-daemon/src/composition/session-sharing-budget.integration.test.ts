import { expect, setSystemTime, test } from "bun:test";
import { crowdedFacts } from "@seatd/host/_crowded-facts";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { MAX_PROCESSES } from "#adapters/transcripts/observed-processes.ts";
import { bindableBeside } from "./_session-sharing-world.ts";
import { takingAnHourEach } from "./_slow-host-reads.ts";

/*
 * What bounds a reading of who shares a session (26-session-identity.md): the processes it reads, never the clock. A
 * busy host gives a read no CPU while the clock runs on, and a reading that finished is the answer however long it
 * took; one with more processes than its budget is not read, and says so.
 */

/** More of the user's processes than 4,096, past what a pass over them was once limited to. */
const CROWD = 5000;

test("a reading the clock says took hours still answers: a rival in its tree leaves both sessions bindable", async () => {
  try {
    expect(await bindableBeside("rival only", { readsOf: takingAnHourEach })).toEqual({
      canBindChosen: true,
      canBindOther: true,
    });
  } finally {
    setSystemTime();
  }
});

test("a rival with more processes than a scan's budget leaves neither session provably the writer's", async () => {
  expect(await bindableBeside("rival only", { rivalChildren: MAX_PROCESSES })).toEqual({
    canBindChosen: false,
    canBindOther: false,
  });
});

test("with more processes for the user than 4,096, a rival in its tree leaves both sessions bindable", async () => {
  const crowded = (facts: ProcessFacts): ProcessFacts => crowdedFacts(facts, { extra: CROWD });
  expect(await bindableBeside("rival only", { readsOf: crowded })).toEqual({
    canBindChosen: true,
    canBindOther: true,
  });
});
