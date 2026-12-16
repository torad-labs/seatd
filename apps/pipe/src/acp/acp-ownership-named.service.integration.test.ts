import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { isAccepted, nameOf } from "./_acp-ownership-accepted.ts";
import { CONTROLS } from "./_acp-ownership-controls.ts";
import { type Played, playedOver } from "./_acp-ownership-played.ts";
import { NAMED } from "./_acp-ownership-sequences.ts";
import { CONTROLS_LATER, NAMED_LATER } from "./_acp-ownership-sequences-later.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * The named sequences of the ownership oracle, each a deterministic run of the generated model's own operations
 * (`_acp-ownership-sequences.ts`) through real sessions, translators, hooks, shims, folders, leases and shells, and
 * each judged by the model's invariants (`_acp-ownership-model-checks.ts`): no signal to a command of another
 * invocation, none while evidence on the way to the Stop is unknown, no outcome claimed unconfirmed, every other
 * command left running, and no record removed that nothing proved removable. A sequence fails by naming the
 * invariant and the operation it failed after.
 *
 * Beside them, their controls (`_acp-ownership-controls.ts`): the same plays with nothing unknown, where the Stop
 * must end its own command and no other. A control shows no violation but those it names, and each of those must be
 * an accepted exception (`_acp-ownership-accepted.ts`). The Stop pressed between two batches of a take-over is not an operation the
 * model has; it is in `acp-ownership-between.service.integration.test.ts`.
 */

afterAll(endOwned);
afterAll(sayWaits);

/** Past this a run is hung, not slow: no wait in it counts time, so a loaded machine only makes it take longer. */
const TEST_MS = 900_000;

/** With `SEATD_OWNERSHIP_TRACE=1` every run says how it went, not only one that did not go as it must. */
const IS_TRACED: boolean = Bun.env.SEATD_OWNERSHIP_TRACE === "1";

/** Says how a run went when it did not go as it must, for whoever reads the failure. */
async function said(name: string, played: Played, isAsExpected: boolean): Promise<void> {
  if (IS_TRACED || !isAsExpected) {
    await Bun.write(Bun.stderr, `${name}\n${played.trace.map((line) => `  ${line}`).join("\n")}\n`);
  }
}

test.each([...NAMED, ...NAMED_LATER])(
  "$name: every ownership invariant holds",
  async ({ name, ops, origin }) => {
    const played = await playedOver(ops, { host: process, origin });
    await said(name, played, played.violations.length === 0);
    expect(played.violations.map(nameOf)).toEqual([]);
  },
  TEST_MS,
);

test.each([...CONTROLS, ...CONTROLS_LATER])(
  "$name",
  async ({ name, ops, origin, comes }) => {
    const played = await playedOver(ops, { host: process, origin });
    const { stops, running, signals } = played;
    const { accepted = [], ...rest } = comes;
    const unaccepted = played.violations.filter((violation) => !isAccepted(violation)).map(nameOf);
    let came: object = { violations: played.violations.map(nameOf), unaccepted, stops, running };
    if (comes.signals !== undefined) {
      came = { ...came, signals };
    }
    if (comes.closed !== undefined) {
      came = { ...came, closed: played.closed };
    }
    if (comes.folders !== undefined) {
      came = { ...came, folders: played.folders };
    }
    const expected = { violations: accepted, unaccepted: [], ...rest };
    await said(name, played, JSON.stringify(came) === JSON.stringify(expected));
    expect(came).toEqual(expected);
  },
  TEST_MS,
);
