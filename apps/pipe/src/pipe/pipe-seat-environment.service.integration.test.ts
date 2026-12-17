import { expect, test } from "bun:test";
import { inScene, PROGRAM, SEAT, SEAT_TOKEN, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The environment a pipe seat's program starts with, and the one a program swapped in on a model change starts with
 * (32-pipe-seats.md section 2): the launcher's own, as its caller gave it, less seatd's variables, plus the seat's
 * identity from the plan. Each key's fate is written out here as the launcher has given it, so a change to the
 * environment contract that changes what a pipe seat's program receives fails here.
 */

const CALLER = "the caller's";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const SET_TRANSLATOR =
  '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const ARGS = ["--input-format", "stream-json", "--model", "claude-sonnet-4-6"];
const SWAPPED = 2;

/** Every key the caller's launcher has, and whether the program receives the caller's value under it. */
const FATES: ReadonlyArray<readonly [key: string, isKept: boolean]> = [
  ["HOME", true],
  ["CUSTOM_FLAG", true],
  // The launcher's caller is the person's own program, so its loaders and its session's keys stay its own.
  ["LD_PRELOAD", true],
  ["NODE_OPTIONS", true],
  ["CLAUDECODE", true],
  ["CLAUDE_CODE_ENTRYPOINT", true],
  ["SEATD_ROOT", false],
  ["SEATD_ENV_DENYLIST", false],
  ["SEATD_SEAT_MODEL", false],
  ["SEATD_ATTACH_TOKEN", false],
  ["SEATD_ATTACH_PREFIX", false],
  ["TORAD_SEAT", false],
  ["TORAD_SEAT_TOKEN", false],
  ["TORAD_SEAT_MODEL", false],
  ["TORAD_ATTACH_TOKEN", false],
  ["TORAD_ATTACH_PREFIX", false],
  ["TORAD_ATTACH_SIZE_FILE", false],
  ["TORAD_FLEET_ROOT", false],
  ["TORAD_SEATD_MAX_SEATS", false],
  ["TORAD_SEAT_MEMORY_MAX", false],
  ["TORAD_ATTACH_X", false],
  ["TORAD_ROLE_TOKEN", false],
  ["TORAD_SEATS_X", false],
  ["TORAD_RUN", true],
];

function valueKept(isKept: boolean): typeof CALLER | undefined {
  if (isKept) {
    return CALLER;
  }
  return undefined;
}

function fatesOf(env: Readonly<Record<string, string>> | undefined): Record<string, string | undefined> {
  return Object.fromEntries(FATES.map(([key]) => [key, env?.[key]]));
}

const EXPECTED = Object.fromEntries(FATES.map(([key, isKept]) => [key, valueKept(isKept)]));
const CALLER_ENV = Object.fromEntries([
  ["PATH", "/usr/bin"],
  ["SEATD_SEAT", "an outer seat"],
  ["SEATD_SEAT_TOKEN", "an outer token"],
  ...FATES.map(([key]) => [key, CALLER]),
]);

test("the program a seat launches and the one a model change swaps in receive the same environment", async () => {
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, ARGS) },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, ARGS), deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === SWAPPED, "the translator started");
      const [first, swapped] = host.started;
      await until(
        () => daemon.reports().some((event) => event.kind === "replaced" && event.pid === swapped?.pid),
        "replacement reported",
      );

      expect(fatesOf(first?.env)).toEqual(EXPECTED);
      expect(fatesOf(swapped?.env)).toEqual(EXPECTED);
      for (const program of [first, swapped]) {
        expect(program?.env.SEATD_SEAT).toBe(SEAT);
        expect(program?.env.SEATD_SEAT_TOKEN).toBe(SEAT_TOKEN);
      }

      swapped?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    CALLER_ENV,
  );
});
