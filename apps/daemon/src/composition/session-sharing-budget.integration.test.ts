import { expect, setSystemTime, test } from "bun:test";
import { crowdedFacts } from "@seatd/host/_crowded-facts";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { MAX_PROCESSES } from "#adapters/transcripts/observed-processes.ts";
import { withSessionWriters } from "./_session-sharing-world.ts";
import { takingAnHourEach } from "./_slow-host-reads.ts";

/*
 * What bounds a reading of who shares a session (26-session-identity.md): the processes it reads, never the clock. A
 * busy host gives a read no CPU while the clock runs on, and a reading that finished is the answer however long it
 * took; one with more processes than its budget is not read, and says so.
 */

/** More of the user's processes than 4,096, past what a pass over them was once limited to. */
const CROWD = 5000;

test("hours spent reading and 5,000 unrelated processes leave the same two sessions bindable", async () => {
  const crowded = (facts: ProcessFacts): ProcessFacts => crowdedFacts(facts, { extra: CROWD });
  await withSessionWriters(async (probe) => {
    const both = { canBindChosen: true, canBindOther: true };
    expect(await probe("rival only", crowded), "crowded host").toEqual(both);
    try {
      expect(await probe("rival only", takingAnHourEach), "slow host").toEqual(both);
    } finally {
      setSystemTime();
    }
  });
});

test("a rival with more processes than a scan's budget leaves neither session provably the writer's", async () => {
  await withSessionWriters(async (probe) => {
    expect(await probe("rival only")).toEqual({ canBindChosen: false, canBindOther: false });
  }, MAX_PROCESSES);
});
