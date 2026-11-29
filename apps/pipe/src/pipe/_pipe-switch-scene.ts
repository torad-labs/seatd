import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Host } from "./_pipe-host.ts";
import { GROUP, SCOPE, SEAT, SEAT_TOKEN, WRAPPER } from "./_pipe-scene.ts";

/*
 * The plan and host wiring of a pipe seat whose model can switch between plain Claude and a translator
 * (32-pipe-seats.md section 2.1), shared by the model-switch integration tests.
 */

const TRANSLATOR = "/home/user/.local/bin/seatd-pipe";
const TRANSLATOR_ARGS = ["--acp"] as const;

/** The daemon's `pipeSpawn` answer for a seat launching `executable args` with one translator switch configured. */
function switchPlan(
  executable: string,
  args: readonly string[],
  options?: { readonly modelSwitches: readonly JsonObject[] },
  /** More of the plan, such as `firstLaunchBypass` and the profile's `bypassArgs`. */
  more: JsonObject = {},
): JsonValue {
  return {
    ok: true,
    result: {
      seat: SEAT,
      token: SEAT_TOKEN,
      argv: [...WRAPPER, executable, ...args],
      env: Object.fromEntries([
        ["SEATD_SEAT", SEAT],
        ["SEATD_SEAT_TOKEN", SEAT_TOKEN],
      ]),
      scope: SCOPE,
      ...(options === undefined && {
        modelSwitch: {
          prefix: "claude-antigravity--",
          translator: TRANSLATOR,
          translatorArgs: TRANSLATOR_ARGS,
          standInFlag: "--stands-in-for",
        },
      }),
      ...options,
      ...more,
    },
  };
}

/** Moves every started program into the seat's scope, and ends a program when it is sent SIGTERM. */
function wireHost(host: Host): void {
  host.onStart((process) => {
    process.moveTo(SCOPE);
  });
  host.onSignal((process, signal) => {
    if (signal === "SIGTERM") {
      process.end({ code: undefined, signal: "SIGTERM" });
    }
  });
}

/** `seatd-pipe`'s own argv for the seat launching `executable args`. */
function cliArgv(root: string, executable: string, args: readonly string[]): readonly string[] {
  return ["--root", root, "--name", SEAT, "--group", GROUP, "--", executable, ...args];
}

export { cliArgv, switchPlan, TRANSLATOR, TRANSLATOR_ARGS, wireHost };
