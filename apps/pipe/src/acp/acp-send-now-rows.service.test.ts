import { expect, test } from "bun:test";
import { SEND_NOW_ORDERING_FLAGS, SEND_NOW_ORDERINGS } from "./_acp-send-now-orderings.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { REGRESSIONS } from "./_acp-session-model-regressions.ts";
import { SEND_NOW_REGRESSIONS } from "./_acp-session-model-send-now-regressions.ts";
import { namingEvery } from "./acp-every-name.policy.ts";
import { SEND_NOW_ROWS, sendNowDecisionOf } from "./acp-send-now.policy.ts";
import type { SendNowDecide, SendNowDecision, SendNowPhase, SendNowPosition } from "./acp-send-now.types.ts";

/*
 * Each row of the Send now table (`acp-send-now.policy.ts`) is held when, with that row's decision replaced by any
 * other, a named sequence fails: a Send now ordering (`_acp-send-now-orderings.ts`) shows another answer or order, or a
 * named regression breaks an invariant. A row no sequence can tell from a wrong one is listed with why it is not held,
 * so the list says what the generated model and the named sequences do not yet reach.
 */

type Pair = `${SendNowPhase}:${SendNowPosition}`;
type Holding = { readonly isHeld: true } | { readonly isHeld: false; readonly why: string };

const HELD: Holding = { isHeld: true };
const NO_HOOKS: Holding = {
  isHeld: false,
  why: "the generated model and the named sequences run no UserPromptSubmit hooks, so no message stands here",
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

const HOLDING = new Map<Pair, Holding>(
  namingEvery<Pair, Holding>()([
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
          "too_late here is kept because the message the runner took may be past the point where it yields; moving " +
          "past one that still yields is no failure, and no sequence yet reaches one past that point",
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
    [
      "busy:taken",
      {
        isHeld: false,
        why: "no sequence has the runner take a message while a turn is in progress (a prompt agy holds, a turn it began)",
      },
    ],
    ["busy:blocked", NO_HOOKS],
    ["busy:not-waiting", DECIDES_NOTHING],
  ]),
);

/** The table with `pair` decided `wrong`, every other row as written. */
function tableWith(pair: Pair, wrong: SendNowDecision): SendNowDecide {
  return (phase: SendNowPhase, position: SendNowPosition): SendNowDecision => {
    if (`${phase}:${position}` === pair) {
      return wrong;
    }
    return sendNowDecisionOf(phase, position);
  };
}

interface Witness {
  readonly name: string;
  fails(decide: SendNowDecide): Promise<boolean>;
}

/** The named sequences, Send now's orderings first, as they fail or hold under a table. */
const WITNESSES: readonly Witness[] = [
  ...SEND_NOW_ORDERINGS.map(
    (ordering): Witness => ({
      name: ordering.name,
      fails: async (decide: SendNowDecide): Promise<boolean> => {
        const { trace } = await runModel(ordering.ops, SEND_NOW_ORDERING_FLAGS, decide);
        return !Bun.deepEquals(ordering.seen(trace), ordering.expected);
      },
    }),
  ),
  ...[...SEND_NOW_REGRESSIONS, ...REGRESSIONS].map(
    (regression): Witness => ({
      name: regression.name,
      fails: async (decide: SendNowDecide): Promise<boolean> =>
        unexcused(await runModel(regression.ops, regression.flags, decide)).length > 0,
    }),
  ),
];

/** The first named sequence from `at` on that fails under `decide`, or none; one at a time, as each owns a session. */
async function firstFailing(decide: SendNowDecide, at = 0): Promise<string | undefined> {
  const witness = WITNESSES[at];
  if (witness === undefined) {
    return undefined;
  }
  if (await witness.fails(decide)) {
    return witness.name;
  }
  return firstFailing(decide, at + 1);
}

/**
 * The decisions that do otherwise than `right` for `pair`. With no work in progress there is nothing to stop, so the
 * three that move the message do the same, and only `too-late` against them is a wrong decision.
 */
function wrongDecisionsOf(pair: Pair, right: SendNowDecision): readonly SendNowDecision[] {
  if (pair.startsWith("busy:")) {
    return ALL_DECISIONS.filter((wrong) => wrong !== right);
  }
  if (right === "too-late") {
    return ["next"];
  }
  return ["too-late"];
}

const MUTANTS = SEND_NOW_ROWS.filter(([pair]) => HOLDING.get(pair)?.isHeld === true).flatMap(
  ([pair, right]) =>
    wrongDecisionsOf(pair, right).map((wrong) => [`${pair} decided ${wrong}`, pair, wrong] as const),
);

test.each(MUTANTS)(
  "a held row is told from a wrong one: %s fails a named sequence",
  async (_name, pair, wrong) => {
    expect(await firstFailing(tableWith(pair, wrong))).toBeString();
  },
);
