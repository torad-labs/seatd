import { afterAll, expect, test } from "bun:test";
import {
  begun,
  type Fault,
  type Ordering,
  type Point,
  pressed,
  type Seen,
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
type Scenario = Omit<Ordering, "first">;

function labelled(scenario: Scenario): Scenario & { readonly label: string } {
  const { fault, at, states } = scenario;
  return { ...scenario, label: `${fault} ${at}, ${states[0]} then ${states[1]}` };
}

const CONFLICTS = WHOLE_OR_IN_CONFLICT.flatMap((fault) =>
  [...STAYS, ...MOVES].map((states) => labelled({ fault, at: "beforeLoss", states })),
);
const LOST_BEFORE = LOST.flatMap((fault) =>
  BEFORE_THE_STOPS.flatMap((at) => STAYS.map((states) => labelled({ fault, at, states }))),
);

// A later loss can only affect the second Stop. A missing owner and no remaining row leave nothing to resume.
const LOST_BETWEEN = LOST.flatMap((fault) =>
  [...STAYS, ...MOVES]
    .filter((states) => !(fault === "ownerUnread" && states[0] !== "resumed" && states[1] === "resumed"))
    .map((states) => labelled({ fault, at: "afterFirstStop", states })),
);

// When evidence is fixed, reversing the order must leave exactly the same rows and commands.
// A fault between Stops is asymmetric: only the later row can be asked first.
function orders(at: Point): readonly Ordering["first"][] {
  if (at === "afterFirstStop") {
    return ["later"];
  }
  return ["earlier", "later"];
}

test.each([...CONFLICTS, ...LOST_BEFORE, ...LOST_BETWEEN])(
  "each Stop is isolated and the final survivors depend only on the evidence ($label)",
  async (scenario) => {
    const outcomes: Seen[] = [];
    const firsts = orders(scenario.at);
    for (const first of firsts) {
      const ordering = { ...scenario, first };
      await inReconnectScene(async (scene) => {
        const started: End[] = [];
        try {
          const play = await begun(scene, started, ordering);
          const expected = expectedOf(ordering);
          for (const { press, left } of expected.presses) {
            expect(await pressed(play, press), `${first} first: ${press}`).toEqual(left);
          }
          await Bun.sleep(SETTLE_MS);
          const settled = await seenNow(play);
          expect(settled, first).toEqual(expected.end);
          outcomes.push(settled);
        } finally {
          endEach(started);
        }
      });
    }
    expect(outcomes).toHaveLength(firsts.length);
    expect(outcomes.at(-1)).toEqual(outcomes[0]);
  },
  MATRIX_TEST_MS,
);
