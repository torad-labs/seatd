/*
 * Generated inputs for tests that state a property, from a seed, so a failing input reruns the same way: Park and
 * Miller's minimal standard generator, whose products stay within the whole numbers a double holds exactly.
 */

const MODULUS = 2_147_483_647;
const MULTIPLIER = 48_271;
/** Two draws joined give a wide number below 2 ** 52, still a whole number a double holds exactly. */
const HIGH_DRAW_BOUND = 2_097_152;

/** A stream of draws from one seed. */
interface Draws {
  /** A whole number from `low` to `high`, both included. */
  between(low: number, high: number): number;
  /** One of `choices`, which must not be empty. */
  pick<Choice>(choices: readonly Choice[]): Choice;
}

function drawsFrom(seed: number): Draws {
  let state = (Math.abs(Math.trunc(seed)) % (MODULUS - 1)) + 1;
  const next = (): number => {
    state = (state * MULTIPLIER) % MODULUS;
    return state;
  };
  const between = (low: number, high: number): number => {
    const wide = (next() % HIGH_DRAW_BOUND) * MODULUS + next();
    return low + (wide % (high - low + 1));
  };
  return {
    between,
    pick: <Choice>(choices: readonly Choice[]): Choice => {
      const chosen = choices[between(0, choices.length - 1)];
      if (chosen === undefined) {
        throw new Error("a draw from no choices");
      }
      return chosen;
    },
  };
}

export type { Draws };
export { drawsFrom };
