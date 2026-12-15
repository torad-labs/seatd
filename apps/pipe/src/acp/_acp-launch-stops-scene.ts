import { hostBootId, hostPidDomain } from "../composition/platform.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import { type WitnessLaunches, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import type { StopPlace } from "./acp-command-watch.adapter.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { CommandStopResult, ConnectionLaunches } from "./acp-session-deps.types.ts";

/*
 * How the tests of a connection's command stops name a launch: by the token the hook gave it, which a row is bound
 * to when it is drawn. The token is read through the reader the drawer itself uses, from the witness folder the
 * stops were made under; the stops themselves are never asked by a name.
 */

/** The witness folder each connection's command stops were made under, for the tests that name a launch. */
const places = new WeakMap<ConnectionLaunches, string>();

/** The command stops, remembered as those of the witness folder `dir`: a name is bound to a launch there. */
function under<Launches extends ConnectionLaunches>(launches: Launches, dir: string | undefined): Launches {
  if (dir !== undefined) {
    places.set(launches, dir);
  }
  return launches;
}

/** The pid space and the boot of the host the tests run on, as the host itself says them. */
function here(): FolderOrigin {
  return { pidDomain: hostPidDomain(), bootId: hostBootId() };
}

/** Where a test's command stops are made: recorded on this host and asked on it, unless the test says otherwise. */
type TestPlace = Omit<StopPlace, "origin" | "host"> & Partial<Pick<StopPlace, "origin" | "host">>;

/** A connection's command stops through the witness folder of `place`, as `witnessLaunchesOf` makes them. */
function stopsUnder(place: TestPlace): WitnessLaunches {
  const whole: StopPlace = { ...place, origin: place.origin ?? here(), host: place.host ?? here() };
  return under(witnessLaunchesOf(whole), place.witnessDir);
}

/**
 * The token of the one launch `agy` announced under `name`, read as a connection's drawer reads it when it binds an
 * invocation to its launch (`acp-launch-bindings.adapter.ts`).
 */
function tokenNamed(launches: ConnectionLaunches, name: string): string | "ambiguous" | undefined {
  const dir = places.get(launches);
  if (dir === undefined) {
    return undefined;
  }
  const bindings = launchBindingsOf(
    { dir, noteRow: undefined, noteRowEnded: undefined },
    (): void => undefined,
  );
  return bindings.tokenOf?.(name);
}

/**
 * Stops the launch `agy` announced under `name`, as a row bound to that launch does: by the launch's own token. A
 * name more than one launch claims binds to none, and is answered so.
 */
function stopNamed(launches: ConnectionLaunches, name: string): Promise<CommandStopResult> {
  const token = tokenNamed(launches, name);
  if (token === "ambiguous") {
    return Promise.resolve({ outcome: "ambiguous" });
  }
  return launches.stopCommand({ taskId: name, token });
}

/** Watches the launch announced under `name` with no signal; nothing when the name binds to no one launch. */
function watchNamed(launches: ConnectionLaunches, name: string): Promise<boolean> | undefined {
  const token = tokenNamed(launches, name);
  if (token === undefined || token === "ambiguous") {
    return undefined;
  }
  return launches.watchCommand?.({ taskId: name, token });
}

const OWNER_ONLY = "600";
const PRIVATE = "700";

/**
 * An earlier stop of the one launch the folder `dir` records wrote down that it was about to signal it, and ended
 * before it said the signal was sent: the mark it left, by its path.
 */
async function intentLeftIn(dir: string): Promise<string> {
  const launches = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: `${dir}/launches` }));
  const [token] = launches;
  if (token === undefined || launches.length !== 1) {
    throw new Error(`the folder records ${launches.length} launches, not one`);
  }
  const mark = `${dir}/signalled/${token}`;
  await Bun.$`mkdir -p ${dir}/signalled`.quiet();
  await Bun.$`chmod ${PRIVATE} ${dir}/signalled`.quiet();
  await Bun.write(mark, "intent\n");
  await Bun.$`chmod ${OWNER_ONLY} ${mark}`.quiet();
  return mark;
}

export { here, intentLeftIn, stopNamed, stopsUnder, tokenNamed, under, watchNamed };
