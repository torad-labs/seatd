import type { Principal } from "./principal.ts";

/** One call a verb's handler answers: who called, and the arguments the protocol's parser produced. */
export interface VerbCall<Arguments> {
  readonly principal: Principal;
  readonly args: Arguments;
  /** Aborts when the caller's connection closes, for a verb whose answer waits; absent off the wire. */
  readonly connectionLost?: AbortSignal | undefined;
}

/**
 * One verb's entry in the daemon's record of handlers, which is keyed by the protocol table's verb names
 * (04-dependency-injection.md, Blocks). A block builds its own entries over its own ports, and the root
 * spreads them into the record, so a verb with no handler does not compile.
 */
export interface VerbHandler<Arguments, Answer> {
  /**
   * Whether the verb starts a seat process. Once the daemon closes admission no launching verb may start
   * one, so a lifecycle verb cannot slip a seat past the shutdown that `spawn` is already held back by.
   */
  readonly isSeatLaunch: boolean;
  run(call: VerbCall<Arguments>): Promise<Answer>;
}

/** What a block's handler runs against: the ports the block declares, and the principal that called. */
export interface VerbContext<Ports> {
  readonly features: Ports;
  readonly principal: Principal;
  readonly connectionLost?: AbortSignal | undefined;
}

/** One verb's handler, its body written over a block's ports and the caller, bound to the ports the root hands in. */
export function handlerOf<Ports, Arguments, Answer>(
  features: Ports,
  verb: {
    run(context: VerbContext<Ports>, args: Arguments): Promise<Answer>;
    readonly isSeatLaunch?: boolean;
  },
): VerbHandler<Arguments, Answer> {
  return {
    isSeatLaunch: verb.isSeatLaunch === true,
    run: (call: VerbCall<Arguments>): Promise<Answer> =>
      verb.run({ features, principal: call.principal, connectionLost: call.connectionLost }, call.args),
  };
}
