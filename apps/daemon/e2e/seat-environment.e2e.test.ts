import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { lastSpecOf, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";

/*
 * The environment a seat launched through the daemon starts with, for a caller that hands it every kind of variable:
 * its own, the loaders the default denylist refuses, seatd's authority under every name, the attach client's settings,
 * a harness session's own keys, and names that only look like seatd's. Each key's fate is written out here as the
 * daemon has given it, so a change to the environment contract that changes what a seat receives fails here.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const SEAT = "environment-seat";
const CALLER = "the caller's";

/** Every key the caller sends, and what the seat receives under it: the caller's value, or nothing. */
const FATES: ReadonlyArray<readonly [key: string, isKept: boolean]> = [
  ["CUSTOM_FLAG", true],
  ["NODE_OPTIONS", true],
  ["LD_PRELOAD", false],
  ["DYLD_INSERT_LIBRARIES", false],
  ["BASH_FUNC_evil", false],
  ["SEATD_ROOT", false],
  ["SEATD_ENV_DENYLIST", false],
  ["SEATD_ATTACH_TOKEN", false],
  ["SEATD_ATTACH_PREFIX", false],
  ["SEATD_ATTACH_SIZE_FILE", false],
  ["SEATD_SEAT_MODEL", false],
  ["TORAD_SEAT_MODEL", false],
  ["TORAD_ATTACH_TOKEN", false],
  ["TORAD_FLEET_ROOT", false],
  ["TORAD_SEATD_MAX_SEATS", false],
  ["TORAD_SEAT_MEMORY_MAX", false],
  ["CLAUDECODE", false],
  ["CLAUDE_CODE_ENTRYPOINT", false],
  ["ANTHROPIC_MODEL", false],
  // Not authority: the attach client's settings by their former names, the role token's former name, which a program
  // in a seat may read, and names seatd never defined.
  ["TORAD_ROLE_TOKEN", true],
  ["TORAD_ATTACH_PREFIX", true],
  ["TORAD_ATTACH_SIZE_FILE", true],
  ["TORAD_RUN", true],
  ["TORAD_SEATS", true],
  ["TORAD_ATTACH_OTHER", true],
];
const IDENTITY = ["SEATD_SEAT", "TORAD_SEAT", "SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"];

/** The value a seat receives under a key the caller set: the caller's when it is kept, else none. */
function valueKept(isKept: boolean): typeof CALLER | undefined {
  if (isKept) {
    return CALLER;
  }
  return undefined;
}

async function makeProgram(directory: string): Promise<void> {
  const program = `${directory}/plain-program`;
  await Bun.write(program, "#!/bin/sh\n");
  await Bun.spawn(["chmod", "755", program]).exited;
}

test("a seat receives the caller's variables less the denylist and seatd's authority, with its own identity", async () => {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([]) }),
  });
  await makeProgram(daemon.home.providerBinDir);
  const env = Object.fromEntries([
    ["PATH", daemon.home.providerBinDir],
    ...FATES.map(([key]) => [key, CALLER]),
    ...IDENTITY.map((key) => [key, CALLER]),
  ]);
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "plain-program", extraArgs: [], env }));
  const received = lastSpecOf(recording, SEAT).env;

  const fates = Object.fromEntries(FATES.map(([key]) => [key, received[key]]));
  const expected = Object.fromEntries(FATES.map(([key, isKept]) => [key, valueKept(isKept)]));
  expect(fates).toEqual(expected);

  expect(received.SEATD_SEAT).toBe(SEAT);
  expect(received.TORAD_SEAT).toBe(SEAT);
  expect(received.SEATD_SEAT_TOKEN).not.toBe(CALLER);
  expect(received.TORAD_SEAT_TOKEN).toBe(received.SEATD_SEAT_TOKEN);
});
