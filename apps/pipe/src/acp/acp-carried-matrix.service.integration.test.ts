import { afterAll, expect, test } from "bun:test";
import {
  begun,
  type Fault,
  type Ordering,
  type Point,
  pressed,
  type State,
  seenNow,
} from "./_acp-carried-matrix-scene.ts";
import { expectedOf } from "./_acp-carried-matrix-verdicts.ts";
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
 * It is held to them press by press: what a Stop left is read as soon as it is answered and before the next is
 * asked, so a Stop that ended the other row's command fails at that press, even in a play whose two Stops are both
 * granted and leave both commands ended. Evidence in conflict or lost never grants a Stop and never proves an exit.
 * What a call id used again makes of a launch is played the same way in
 * `acp-launch-reuse-names.service.integration.test.ts`.
 */

afterAll(endOwned);

const MATRIX_TEST_MS = 60_000;
/** Long enough for a signal sent after the last answer to have ended the shell. */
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
  "ordering ($label): each Stop ends exactly its own command or none, the other runs on, and Desktop gets the right answer and list each time",
  async (ordering) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const play = await begun(scene, started, ordering);
        const expected = expectedOf(ordering);
        for (const { press, left } of expected.presses) {
          expect({ press, left: await pressed(play, press) }).toEqual({ press, left });
        }
        await Bun.sleep(SETTLE_MS);
        expect(await seenNow(play)).toEqual(expected.end);
      } finally {
        endEach(started);
      }
    });
  },
  MATRIX_TEST_MS,
);
