import type { Contract, Effect, Exit, RequestIntent, Source } from "./program-data.types.ts";

/** Alternatives are separate authorized terminal events, not a waiver of any monitor or duty. */
function isProofEvent(contract: Contract | undefined, event: string): boolean {
  return (
    contract !== undefined &&
    (event === contract.proof || contract.proofAlternatives?.includes(event) === true)
  );
}

function destinations(exits: readonly Exit[], spec: Contract): string[] {
  return exits.flatMap((exit) => {
    if (exit.kind === "stop") {
      return [];
    }
    if (exit.kind === "emit") {
      return [exit.port];
    }
    if (exit.kind === "awakeable") {
      return [exit.port, ...destinations([exit.onExpire], spec)];
    }
    if (exit.kind === "attach") {
      const effect: Effect | undefined = spec.effects[exit.port];
      if (effect) {
        return Object.keys(effect.outcomes);
      }
      return [exit.port];
    }
    const effect: Effect | undefined = spec.effects[exit.action];
    if (!effect) {
      throw new Error(`Unknown action ${exit.action}`);
    }
    const outcomes = Object.keys(effect.outcomes);
    if (!exit.reply) {
      return outcomes;
    }
    const { accepted, wake } = exit.reply;
    return [...outcomes.filter((event) => event !== accepted), ...destinations([wake], spec)];
  });
}

function acknowledgement(source: Source, spec: Contract, exit: RequestIntent): string | undefined {
  const matching = source.caps?.find((member) => member.id === exit.cap);
  const bare = exit.action.slice((exit.cap?.length ?? -1) + 1);
  let [expected] = Object.keys(spec.effects[exit.action]?.outcomes ?? {});
  if (matching && matching.kind !== "daemon-stream") {
    expected = matching.endpoint?.outcomes?.[bare]?.success ?? expected;
  }
  return expected;
}

export { acknowledgement, destinations, isProofEvent };
