import { expect, test } from "bun:test";
import { SEND_NOW_ORDERING_FLAGS, SEND_NOW_ORDERINGS } from "./_acp-send-now-orderings.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { REGRESSIONS, type Regression } from "./_acp-session-model-regressions.ts";
import { SEND_NOW_REGRESSIONS } from "./_acp-session-model-send-now-regressions.ts";
import { namingEvery } from "./acp-every-name.policy.ts";
import { SEND_NOW_ROWS } from "./acp-send-now.policy.ts";
import type { SendNowDecision, SendNowPair, SendNowRows } from "./acp-send-now.types.ts";

/*
 * Each row of the Send now table (`acp-send-now.policy.ts`) is held when, given to the session with that row's decision
 * replaced by any other that acts otherwise, a named sequence fails: a Send now ordering (`_acp-send-now-orderings.ts`)
 * shows another answer or order, or a named regression breaks an invariant. A row no sequence can tell from a wrong one is listed with why it is not held,
 * so the list says what the generated model and the named sequences do not yet reach.
 */

type Holding = { readonly isHeld: true } | { readonly isHeld: false; readonly why: string };

const HELD: Holding = { isHeld: true };
const NO_HOOKS: Holding = {
  isHeld: false,
  why: "the generated model and the named sequences run no UserPromptSubmit hooks, so no message stands here",
};
const TAKEN_WHILE_BUSY: Holding = {
  isHeld: false,
  why:
    "no ordering or regression has the runner take a message while a turn is in progress (a prompt agy still holds, " +
    "a turn it began), so changing this row fails none; whether the generated model reaches it is not shown",
};
const DECIDES_NOTHING: Holding = {
  isHeld: false,
  why: "the handler answers too_late whenever the message is not waiting, whatever this row says",
};
const ALL_DECISIONS: readonly SendNowDecision[] = [
  "next",
  "next-stop-running",
  "next-stop-when-admitted",
  "too-late",
];

const HOLDING = new Map<SendNowPair, Holding>(
  namingEvery<SendNowPair, Holding>()([
    ["idle:free", HELD],
    [
      "idle:behind-mode",
      {
        isHeld: false,
        why:
          "no sequence leaves the message in the queue behind only a mode change while nothing runs: the runner takes " +
          "it to wait for the mode there (`taken`)",
      },
    ],
    ["idle:behind-waiting-mode-then-hooks", NO_HOOKS],
    ["idle:behind-sent-mode-then-hooks", NO_HOOKS],
    ["idle:hooks-deciding", NO_HOOKS],
    [
      "idle:behind-message",
      {
        isHeld: false,
        why:
          "no sequence leaves a message waiting ahead of another while nothing runs: the runner takes the first at " +
          "once, and Send now counts its turn as work about to run (`busy`)",
      },
    ],
    ["idle:taken", HELD],
    ["idle:blocked", NO_HOOKS],
    ["idle:not-waiting", DECIDES_NOTHING],
    ["busy:free", HELD],
    ["busy:behind-mode", HELD],
    ["busy:behind-waiting-mode-then-hooks", NO_HOOKS],
    ["busy:behind-sent-mode-then-hooks", NO_HOOKS],
    ["busy:hooks-deciding", NO_HOOKS],
    ["busy:behind-message", HELD],
    ["busy:taken", TAKEN_WHILE_BUSY],
    ["busy:blocked", NO_HOOKS],
    ["busy:not-waiting", DECIDES_NOTHING],
  ]),
);

/**
 * A wrong decision that acts as the right one. A mode change is made as soon as its turn comes, so a message it alone
 * holds is admitted as the work is stopped.
 */
const ALIKE: ReadonlyMap<SendNowPair, SendNowDecision> = new Map([
  ["busy:behind-mode", "next-stop-when-admitted"],
]);

/** A copy of the table with `pair` decided `wrong`, every other row as written. */
function tableWith(pair: SendNowPair, wrong: SendNowDecision): SendNowRows {
  return SEND_NOW_ROWS.map(([named, decision]): readonly [SendNowPair, SendNowDecision] => {
    if (named === pair) {
      return [named, wrong];
    }
    return [named, decision];
  });
}

interface Witness {
  readonly name: string;
  fails(rows: SendNowRows): Promise<boolean>;
}

/** A regression with the exact same operations and launch flags as an ordering needs
 * only one session. Check both the observed order and the model invariants on that trace. */
function coveredByOrdering(regression: Regression): boolean {
  return (
    Bun.deepEquals(regression.flags, SEND_NOW_ORDERING_FLAGS) &&
    SEND_NOW_ORDERINGS.some((ordering) => Bun.deepEquals(ordering.ops, regression.ops))
  );
}

const WITNESSES: readonly Witness[] = [
  ...SEND_NOW_ORDERINGS.map(
    (ordering): Witness => ({
      name: ordering.name,
      fails: async (rows: SendNowRows): Promise<boolean> => {
        const run = await runModel(ordering.ops, SEND_NOW_ORDERING_FLAGS, rows);
        return !Bun.deepEquals(ordering.seen(run.trace), ordering.expected) || unexcused(run).length > 0;
      },
    }),
  ),
  ...[...SEND_NOW_REGRESSIONS, ...REGRESSIONS]
    .filter((regression) => !coveredByOrdering(regression))
    .map(
      (regression): Witness => ({
        name: regression.name,
        fails: async (rows: SendNowRows): Promise<boolean> =>
          unexcused(await runModel(regression.ops, regression.flags, rows)).length > 0,
      }),
    ),
];

/**
 * The decisions that act otherwise than `right` for `pair`. With no work in progress or about to run a stop stops
 * nothing, so `next-stop-running` and `next-stop-when-admitted` act as `next`.
 */
function wrongDecisionsOf(pair: SendNowPair, right: SendNowDecision): readonly SendNowDecision[] {
  if (pair.startsWith("busy:")) {
    return ALL_DECISIONS.filter((wrong) => wrong !== right && wrong !== ALIKE.get(pair));
  }
  if (right === "too-late") {
    return ["next"];
  }
  return ["too-late"];
}

test("each held Send now row rejects every different effect with a witness that passes on the real table", async () => {
  const controls = new Set<Witness>();
  const held = SEND_NOW_ROWS.filter(([pair]) => HOLDING.get(pair)?.isHeld === true);
  expect(new Set(held.map(([pair]) => pair))).toEqual(
    new Set(["idle:free", "idle:taken", "busy:free", "busy:behind-mode", "busy:behind-message"]),
  );
  for (const [pair, right] of held) {
    for (const wrong of wrongDecisionsOf(pair, right)) {
      const changed = tableWith(pair, wrong);
      let detected: Witness | undefined;
      for (const witness of WITNESSES) {
        if (await witness.fails(changed)) {
          detected = witness;
          controls.add(witness);
          break;
        }
      }
      expect(detected?.name, `${pair}: ${right} replaced by ${wrong}`).toBeString();
    }
  }
  for (const control of controls) {
    expect(await control.fails(SEND_NOW_ROWS), control.name).toBe(false);
  }
});
