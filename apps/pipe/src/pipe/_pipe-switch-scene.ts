import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { GROUP, SCOPE, SEAT, SEAT_TOKEN, until, WRAPPER } from "./_pipe-scene.ts";
import { isPlainRecord } from "./pipe-child-seats.policy.ts";

/*
 * The plan and host wiring of a pipe seat whose model can switch between plain Claude and a translator
 * (docs/architecture.md section 2.1), shared by the model-switch integration tests.
 */

const TRANSLATOR = "/home/user/.local/bin/seatd-pipe";
const TRANSLATOR_ARGS = ["--agy"] as const;
const REPLAY_ID_PREFIX = "seatd-pipe-replay-";
const REQUEST_ID_FIELD = "request_id";

/** The Desktop payload delivered to the program. Only translators have a private input identification protocol. */
function desktopInputOf(program: FakeProcess | undefined): string {
  const raw = program?.read?.join("") ?? "";
  if (program?.argv.includes("--agy") !== true && program?.argv.includes("--codex") !== true) {
    return raw;
  }
  return raw
    .split("\n")
    .filter((line) => !line.startsWith('{"type":"seatd_identify_input",'))
    .join("\n");
}

/** Parses `raw` into non-empty lines, checking that the first line is `originalInit` with a synthetic request_id. */
function replayedLinesMatch(raw: string, originalInit: string, expectedTail: readonly string[]): boolean {
  const lines = raw.split("\n").filter((entry) => entry.length > 0);
  if (lines.length !== 1 + expectedTail.length) {
    return false;
  }
  const [first, ...rest] = lines;
  if (first === undefined || rest.join("\n") !== expectedTail.join("\n")) {
    return false;
  }
  try {
    const parsedFirst: unknown = JSON.parse(first);
    const parsedOrig: unknown = JSON.parse(originalInit);
    if (!(isPlainRecord(parsedFirst) && isPlainRecord(parsedOrig))) {
      return false;
    }
    const replayedId = parsedFirst[REQUEST_ID_FIELD];
    if (typeof replayedId !== "string" || !replayedId.startsWith(REPLAY_ID_PREFIX)) {
      return false;
    }
    const normalized = { ...parsedFirst, [REQUEST_ID_FIELD]: parsedOrig[REQUEST_ID_FIELD] };
    return JSON.stringify(normalized) === JSON.stringify(parsedOrig);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}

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

/** The replacement reads the switch it was started for and accepts it, as a program that can run that model does. */
async function acceptSwitch(program: FakeProcess | undefined, requestId: string): Promise<void> {
  await until(
    () => program?.read?.join("").includes(`"${requestId}"`) === true,
    "the replacement read the switch",
  );
  program?.say(
    `{"type":"control_response","response":{"subtype":"success","request_id":"${requestId}","response":{}}}`,
  );
}

/** `seatd-pipe`'s own argv for the seat launching `executable args`. */
function cliArgv(root: string, executable: string, args: readonly string[]): readonly string[] {
  return ["--root", root, "--name", SEAT, "--group", GROUP, "--", executable, ...args];
}

export {
  acceptSwitch,
  cliArgv,
  desktopInputOf,
  REPLAY_ID_PREFIX,
  replayedLinesMatch,
  switchPlan,
  TRANSLATOR,
  TRANSLATOR_ARGS,
  wireHost,
};
