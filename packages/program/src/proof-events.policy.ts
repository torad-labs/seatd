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

/** The events an exit itself raises, without those of a wait that expires. */
function directEvents(exit: Exit, spec: Contract): string[] {
  if (exit.kind === "stop") {
    return [];
  }
  if (exit.kind === "awakeable") {
    if (exit.isTimer === true) {
      return [];
    }
    return [exit.port];
  }
  if (exit.kind === "emit") {
    return [exit.port];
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
  return [...outcomes.filter((event) => event !== accepted), wake.port];
}

/** The exit taken when the wait this one starts expires. */
function expiryOf(exit: Exit): Exit | undefined {
  if (exit.kind === "awakeable") {
    return exit.onExpire;
  }
  if (exit.kind === "request") {
    return exit.reply?.wake.onExpire;
  }
  return undefined;
}

function destinations(exits: readonly Exit[], spec: Contract): string[] {
  return exits.flatMap((exit) => {
    const events = directEvents(exit, spec);
    const expiry = expiryOf(exit);
    if (expiry) {
      return [...events, ...destinations([expiry], spec)];
    }
    return events;
  });
}

/** Queues what an exit raises, and returns the exit its expiry takes, for the caller to charge and follow. */
function enqueueDestinations<T extends { event: string }>(
  queue: T[],
  next: T,
  exit: Exit,
  contract: Contract,
): Exit | undefined {
  for (const event of directEvents(exit, contract)) {
    queue.push({ ...next, event });
  }
  return expiryOf(exit);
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

export { acknowledgement, destinations, directEvents, enqueueDestinations, isProofEvent, isSuccessfulStop };
