import type { AcpSessionDeps } from "./acp.types.ts";
import type { AgyOpened, AgyOpening } from "./agy-connection.types.ts";

/*
 * A start of `agy` a test holds open, as a relaunch that opens slowly: the translator begins it and waits until the
 * test releases it, so the test can act while the runner waits for that `agy`.
 */

type StartAgy = AcpSessionDeps["startAgy"];

/** A held start of `agy`: whether the translator has begun it, and the release that lets it open. */
interface StartHold {
  isBegun(): boolean;
  release(): void;
}

/** The next start of `agy` a test may hold. */
interface StartGate {
  /** Holds the next start that passes the gate until the hold returned is released. */
  hold(): StartHold;
  /** A start of `agy` passes: it waits until released when a hold is armed, and uses that hold up. */
  pass(): Promise<void>;
}

function createStartGate(): StartGate {
  let armed: PromiseWithResolvers<void> | undefined;
  let isBegun = false;
  return {
    hold: (): StartHold => {
      const held = Promise.withResolvers<void>();
      armed = held;
      isBegun = false;
      return { isBegun: (): boolean => isBegun, release: (): void => held.resolve() };
    },
    pass: async (): Promise<void> => {
      const held = armed;
      if (held === undefined) {
        return;
      }
      armed = undefined;
      isBegun = true;
      await held.promise;
    },
  };
}

/** `startAgy`, each `agy` it starts opening only once `opens` settles. */
function openingAfter(startAgy: StartAgy, opens: () => Promise<void>): StartAgy {
  return (...args: Parameters<StartAgy>): ReturnType<StartAgy> => {
    const { connection, reason } = startAgy(...args);
    if (connection === undefined) {
      return { connection, reason };
    }
    return {
      connection: {
        ...connection,
        open: async (opening: AgyOpening): Promise<AgyOpened> => {
          await opens();
          return await connection.open(opening);
        },
      },
      reason,
    };
  };
}

export type { StartGate, StartHold };
export { createStartGate, openingAfter };
