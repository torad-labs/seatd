import { describeError } from "../../acp/acp-error.policy.ts";
import type { AgyPipeDeps } from "./agy-pipe.types.ts";

/*
 * Every start of `agy` that needs its account goes through here. `agy` reads its sign-in from the password store. When
 * the store does not answer within 5 s, `agy` notes that in a file, and each `agy` started in the next hour skips the
 * store and says that it is signed out (agy 1.6.4). So a sign-out that comes with that file is no sign-out: the file
 * is removed and `agy` is started again.
 */

/** What `agy` says without an account: asked for its models, and started on its pipe (agy 1.6.4). */
const SIGNED_OUT = /Please sign in to view available models|authentication failed or timed out/u;
/** How often `agy` is started in all: a busy machine can keep the store from answering more than once. */
const STARTS = 4;
const NO_ACCOUNT =
  "agy is signed in to no Google account. Run `agy` in a terminal and sign in, then press Try again.";
const STORE_SILENT =
  "agy could not reach the password store that holds its sign-in. The store may be locked or busy: unlock it, then press Try again.";

interface Tries {
  /** The starts left, this one among them. */
  readonly left: number;
  /** An `agy` before this one had not read the store. */
  readonly isHealing: boolean;
  /** The `agy` just before this one said that it is signed out, with no file there. */
  readonly hasSaidSignedOut: boolean;
}

async function startWithin<Started>(
  start: () => Promise<Started>,
  deps: Pick<AgyPipeDeps, "retryPasswordStore" | "log">,
  { left, isHealing, hasSaidSignedOut }: Tries,
): Promise<Started> {
  try {
    const started = await start();
    if (isHealing) {
      deps.log("seatd-pipe: agy had stopped reading the password store; started again, it is signed in");
    }
    return started;
  } catch (error: unknown) {
    if (!SIGNED_OUT.test(describeError(error))) {
      throw error;
    }
  }
  const wasStoreSilent = await deps.retryPasswordStore();
  // Another session may have removed the file while this `agy` started, so only a second word is believed.
  if (!wasStoreSilent && hasSaidSignedOut) {
    throw new Error(NO_ACCOUNT);
  }
  if (left === 1) {
    throw new Error(STORE_SILENT);
  }
  return await startWithin(start, deps, {
    left: left - 1,
    isHealing: isHealing || wasStoreSilent,
    hasSaidSignedOut: !wasStoreSilent,
  });
}

/** Starts `agy` with `start`, and again while the password store keeps it from its account; rejects with why not. */
function startSignedIn<Started>(
  start: () => Promise<Started>,
  deps: Pick<AgyPipeDeps, "retryPasswordStore" | "log">,
): Promise<Started> {
  return startWithin(start, deps, { left: STARTS, isHealing: false, hasSaidSignedOut: false });
}

export { startSignedIn };
