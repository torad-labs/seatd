import type { Principal } from "./principal.ts";
import type { CallerRealm } from "./realm.types.ts";

/**
 * The mark of a waiting verb's handler. It is not exported, so only `waitingHandlerOf` makes a handler that bears
 * it: a handler spread from `handlerOf` with a mark added by hand does not type-check as a waiting one.
 */
const CONNECTION_LIFETIME: unique symbol = Symbol("connection lifetime");

/** Why `connectionLost` aborts when the daemon closed the connection as idle: its caller may still be there. */
export const CLOSED_AS_IDLE: unique symbol = Symbol("connection closed as idle");

/** One call a verb's handler answers: who called, and the arguments the protocol's parser produced. */
export interface VerbCall<Arguments> {
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly args: Arguments;
  /**
   * Aborts when the caller's connection closes, with `CLOSED_AS_IDLE` as the reason when the daemon closed it for
   * being idle. A call made off the wire, as a test makes one, gives its own.
   */
  readonly connectionLost: AbortSignal;
}

/**
 * One verb's entry in the daemon's record of handlers, which is keyed by the protocol table's verb names
 * (04-dependency-injection.md, Blocks). A block builds its own entries over its own ports, and the root
 * spreads them into the record, so a verb with no handler does not compile.
 */
export interface VerbHandler<Arguments, Answer> {
  /**
   * Whether this call starts a seat process. Once the daemon closes admission no launching call may start
   * one, so a lifecycle verb cannot slip a seat past the shutdown that `spawn` is already held back by. A call of a
   * launching verb that starts none, as a pipe seat's caller registering again a process this daemon still runs, is
   * no launch.
   */
  launchesSeat(args: Arguments): boolean;
  /**
   * Whether this call says what became of something the daemon handed its caller before it quiesced. The quiesce waits
   * for that word, so it is still taken then, where every other call is refused.
   */
  endsHandedWork(args: Arguments): boolean;
  run(call: VerbCall<Arguments>): Promise<Answer>;
}

/** What a block's handler runs against: the ports the block declares, and the principal that called. */
export interface VerbContext<Ports> {
  readonly features: Ports;
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly connectionLost?: AbortSignal | undefined;
}

/** What a waiting verb's handler runs against: its connection's lifetime is always there, for its wait to end with. */
export interface WaitingVerbContext<Ports> extends VerbContext<Ports> {
  readonly connectionLost: AbortSignal;
}

/**
 * The handler of a verb whose row in the protocol's table says it waits (docs/agent-integration.md, Waiting verbs). The
 * daemon's record of handlers takes nothing else for such a verb, and only `waitingHandlerOf` makes one, so the
 * body of every waiting verb has its connection's lifetime in hand.
 */
export interface WaitingVerbHandler<Arguments, Answer> extends VerbHandler<Arguments, Answer> {
  readonly [CONNECTION_LIFETIME]: true;
}

/** One verb's handler, its body written over a block's ports and the caller, bound to the ports the root hands in. */
export function handlerOf<Ports, Arguments, Answer>(
  features: Ports,
  verb: {
    run(context: VerbContext<Ports>, args: Arguments): Promise<Answer>;
    /** True for a verb every call of which launches, or the test of each call's arguments. Absent, none launches. */
    readonly isSeatLaunch?: boolean | ((features: Ports, args: Arguments) => boolean);
    endsHandedWork?(args: Arguments): boolean;
  },
): VerbHandler<Arguments, Answer> {
  const { isSeatLaunch } = verb;
  return {
    endsHandedWork: (args: Arguments): boolean => verb.endsHandedWork?.(args) === true,
    launchesSeat: (args: Arguments): boolean => {
      if (typeof isSeatLaunch === "function") {
        return isSeatLaunch(features, args);
      }
      return isSeatLaunch === true;
    },
    run: (call: VerbCall<Arguments>): Promise<Answer> =>
      verb.run(
        {
          features,
          principal: call.principal,
          ...(call.realm !== undefined && { realm: call.realm }),
          connectionLost: call.connectionLost,
        },
        call.args,
      ),
  };
}

/**
 * A waiting verb's handler, its body written over a block's ports, the caller and the lifetime of the
 * connection the call came on. A waiting verb starts no seat.
 */
export function waitingHandlerOf<Ports, Arguments, Answer>(
  features: Ports,
  verb: { run(context: WaitingVerbContext<Ports>, args: Arguments): Promise<Answer> },
): WaitingVerbHandler<Arguments, Answer> {
  return {
    [CONNECTION_LIFETIME]: true,
    launchesSeat: (): boolean => false,
    endsHandedWork: (): boolean => false,
    run: (call: VerbCall<Arguments>): Promise<Answer> =>
      verb.run(
        {
          features,
          principal: call.principal,
          ...(call.realm !== undefined && { realm: call.realm }),
          connectionLost: call.connectionLost,
        },
        call.args,
      ),
  };
}
