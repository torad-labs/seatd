import { afterAll, expect, test } from "bun:test";
import { type Fault, type Ordering, type Point, played, type State } from "./_acp-carried-matrix-scene.ts";
import { expectedOf } from "./_acp-carried-matrix-verdicts.ts";
import { endsOf, listedNow } from "./_acp-carried-rows-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";

/*
 * The ordering matrix (`_acp-carried-matrix-scene.ts`): two real commands under two connections of one session,
 * played over the orders their events can come in. The earlier command's evidence is whole (two distinct launches,
 * the positive control), in conflict (a second row under its row's id, or a row of another name claiming its
 * launch), or lost (its row record or its folder's owner record made unreadable, before or after each step: before
 * its connection is lost, after it, once the session is where the first Stop finds it, and between the two Stops).
 * Either row is asked to stop first, and the session is live, detached or resumed at each Stop.
 *
 * Every play is held to the same three things (`_acp-carried-matrix-verdicts.ts`): exactly the intended process
 * exited, the other runs on, and Desktop was given the right answer to each Stop and the right list of running rows.
 * Evidence in conflict or lost never grants a Stop and never proves an exit. What a call id used again makes of a
 * launch is played the same way in `acp-launch-reuse-names.service.integration.test.ts`.
 */

afterAll(endOwned);

const MATRIX_TEST_MS = 60_000;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const STAYS: readonly (readonly [State, State])[] = [
  ["live", "live"],
  ["detached", "detached"],
  ["resumed", "resumed"],
];
const MOVES: readonly (readonly [State, State])[] = [
  ["live", "detached"],
  ["live", "resumed"],
  ["detached", "resumed"],
];
const WHOLE_OR_IN_CONFLICT: readonly Fault[] = ["none", "duplicate", "claim"];
const LOST: readonly Fault[] = ["rowUnread", "ownerUnread"];
const BEFORE_THE_STOPS: readonly Point[] = ["beforeLoss", "afterLoss", "atState"];
const FIRSTS = ["earlier", "later"] as const;

function labelled(ordering: Ordering): Ordering & { readonly label: string } {
  const { fault, at, first, states } = ordering;
  return { ...ordering, label: `${fault} ${at}, ${first} row first, ${states[0]} then ${states[1]}` };
}

/** Evidence whole or in conflict from the start, wherever the session is at each Stop. */
const CONFLICTS = WHOLE_OR_IN_CONFLICT.flatMap((fault) =>
  [...STAYS, ...MOVES].flatMap((states) =>
    FIRSTS.map((first) => labelled({ fault, at: "beforeLoss", first, states })),
  ),
);

/** A record lost before the first Stop, wherever the session stays for both Stops. */
const LOST_BEFORE = LOST.flatMap((fault) =>
  BEFORE_THE_STOPS.flatMap((at) =>
    STAYS.flatMap((states) => FIRSTS.map((first) => labelled({ fault, at, first, states }))),
  ),
);

/**
 * A record lost between the two Stops, the later row stopped first: the earlier row's Stop meets the loss. A folder
 * whose owner record is lost before the session is resumed is nobody's to take over, and with the later row stopped
 * nothing is left to resume: those plays have no successor, and are not played.
 */
const LOST_BETWEEN = LOST.flatMap((fault) =>
  [...STAYS, ...MOVES]
    .filter((states) => !(fault === "ownerUnread" && states[0] !== "resumed" && states[1] === "resumed"))
    .map((states) => labelled({ fault, at: "afterFirstStop", first: "later", states })),
);

test.each([...CONFLICTS, ...LOST_BEFORE, ...LOST_BETWEEN])(
  "ordering ($label): exactly the intended process exits, the other runs on, and Desktop gets the right answers and list",
  async (ordering) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const left = await played(scene, started, ordering);
        const expected = expectedOf(ordering, left);

        expect(left.replies).toMatchObject(expected.replies);
        await left.later.shell.exited;
        expect(left.later.shell.signalCode).toBe("SIGTERM");
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(left.earlier.shell.pid)).toBe(expected.isEarlierRunning);
        const listed = listedNow(left.scene);
        expect(listed).not.toContain(left.later.row);
        const rows = [left.earlier.row, left.claimant ?? ""].filter((row) => row !== "");
        expect(rows.filter((row) => listed.includes(row))).toEqual(expected.listed);
        const ends = left.scenes.flatMap((spoken) => endsOf(spoken, left.earlier.row));
        expect(ends.map((end) => end.status)).toEqual(expected.earlierEnds);
      } finally {
        endEach(started);
      }
    });
  },
  MATRIX_TEST_MS,
);
