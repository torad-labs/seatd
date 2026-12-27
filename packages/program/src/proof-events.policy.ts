import type { Contract, Effect, Exit, RequestIntent, Source } from "./program-data.types.ts";

/** Alternatives are separate authorized terminal events, not a waiver of any monitor or duty. */
function isProofEvent(contract: Contract | undefined, event: string): boolean {
  return (
    contract !== undefined &&
    (event === contract.proof || contract.proofAlternatives?.includes(event) === true)
  );
}

function isSuccessfulStop(
  exit: Exit,
): exit is Extract<Exit, { kind: "stop" }> & { disposition: "success" | "graduated" } {
  return exit.kind === "stop" && (exit.disposition === "success" || exit.disposition === "graduated");
}

function outcomesFor(spec: Contract, action: string): Effect["outcomes"] {
  const effect: Effect | undefined = spec.effects[action];
  if (!effect) {
    throw new Error(`Unknown action ${action}`);
  }
  return effect.outcomes;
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
    const outcomes = Object.keys(outcomesFor(spec, exit.action));
    if (!exit.reply) {
      return outcomes;
    }
    const { accepted, wake } = exit.reply;
    return [...outcomes.filter((event) => event !== accepted), ...destinations([wake], spec)];
  });
}

function enqueueDestinations<T extends { event: string }>(
  queue: T[],
  next: T,
  exit: Exit,
  contract: Contract,
): Exit | undefined {
  if (exit.kind === "awakeable") {
    queue.push({ ...next, event: exit.port });
    return exit.onExpire;
  }
  if (exit.kind === "request" && exit.reply) {
    for (const event of Object.keys(outcomesFor(contract, exit.action))) {
      if (event !== exit.reply.accepted) {
        queue.push({ ...next, event });
      }
    }
    return exit.reply.wake;
  }
  for (const event of destinations([exit], contract)) {
    queue.push({ ...next, event });
  }
  return undefined;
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

export { acknowledgement, destinations, enqueueDestinations, isProofEvent, isSuccessfulStop };
