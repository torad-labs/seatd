// A fixed, small sample for the generated session models, so a local or quick run stays cheap. Their pinned
// counterexamples run all the same.
const SEED = "20261221";
const DRAWS = "50";
const MODELS = ["ACP_MODEL", "ACP_QUIET", "ACP_BACKGROUND_MODEL"];

/** `env` with the sample set, and never a replay of one shrunk failure inherited from the caller. */
export function sampleEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const inherited = Object.entries(env).filter(([name]) => name !== "ACP_MODEL_PATH");
  const sample = MODELS.flatMap((model) => [
    [`${model}_SEED`, SEED],
    [`${model}_RUNS`, DRAWS],
  ]);
  return Object.fromEntries([...inherited, ...sample]);
}
