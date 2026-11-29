/*
 * Seeded environments for the escape's property tests: the same environments on every run, full of secret-like
 * values with awkward fragments in them and of names no environment should carry, so the hand-off's round-trip
 * and the argv's freedom from values are checked against more than the cases anyone would write by hand.
 */

const GENERATOR_MULTIPLIER = 1_103_515_245;
const GENERATOR_STEP = 12_345;
const GENERATOR_RANGE = 2_147_483_648;
const GENERATOR_SEED = 20_261_124;
const ROUND_COUNT = 60;
const VALUES_PER_ROUND = 8;
const FRAGMENTS_PER_VALUE = 4;
const NAME_SPREAD = 97;
const VALUE_FRAGMENTS = ["sk-", "$HOME", " ", "=", "\n", "'", "%h", "a/b", "--", "\t", ":"] as const;
/** Names no environment should carry, which must still never become an assignment holding a value. */
const AWKWARD_NAMES = ["A=B", "HAS SPACE", "9BAD", "__proto__", "BASH_FUNC_f%%"] as const;

/** A small seeded generator, so the environments below are the same on every run. */
function seeded(seed: number): () => number {
  let state = seed;
  return (): number => {
    state = (state * GENERATOR_MULTIPLIER + GENERATOR_STEP) % GENERATOR_RANGE;
    return state;
  };
}

function generatedValueOf(next: () => number, label: string): string {
  let value = `value-${label}-`;
  for (let part = 0; part < FRAGMENTS_PER_VALUE; part += 1) {
    value += VALUE_FRAGMENTS[next() % VALUE_FRAGMENTS.length] ?? "";
  }
  return value + String(next());
}

/** One generated environment, with every value it carries, so a test can look for each where it must not be. */
interface GeneratedEnv {
  readonly env: Record<string, string>;
  readonly values: readonly string[];
}

function generatedEnvOf(next: () => number, round: number): GeneratedEnv {
  const entries: [string, string][] = [];
  const values: string[] = [];
  for (let count = 0; count < VALUES_PER_ROUND; count += 1) {
    const value = generatedValueOf(next, `${round}-${count}`);
    values.push(value);
    entries.push([`GEN_${count}_${next() % NAME_SPREAD}`, value]);
  }
  for (const name of AWKWARD_NAMES) {
    const value = generatedValueOf(next, `${round}-${name}`);
    values.push(value);
    entries.push([name, value]);
  }
  return { env: Object.fromEntries(entries), values };
}

export type { GeneratedEnv };
export { GENERATOR_SEED, generatedEnvOf, ROUND_COUNT, seeded };
