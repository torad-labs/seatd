import type { SeatdClient } from "@seatd/client/seatd-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { type Host, hostDeps } from "./_pipe-host.ts";
import { type Script, type StandIn, standIn } from "./_pipe-stand-in.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";

/*
 * One scene of `seatd-pipe`'s integration tests (docs/architecture.md section 2): a stand-in daemon of its own
 * (`_pipe-stand-in.ts`) and the host's process table (`_pipe-host.ts`), with the seat, the program and the plans the
 * tests share.
 */

const SEAT = "desk";
const SEAT_TOKEN = "5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed";
const SCOPE = "seatd-spawn-desk-00000001.scope";
const PROGRAM = "/opt/claude/claude";
const PROGRAM_ARGS = ["--input-format", "stream-json"];
const GROUP = "desktop";
const CALLER_SECRET = "the caller's own sign-in";
const PROGRAM_EXIT = 7;
const UNTIL_TRIES = 2000;
const UNTIL_PAUSE_MS = 2;
/** A wrapper that moves itself into the containment and then becomes the program, as `systemd-run --scope` does. */
const WRAPPER = ["/usr/libexec/containment-wrapper", `--into=${SCOPE}`, "--"];
const CALLER_ENV: Readonly<Record<string, string>> = Object.fromEntries([
  ["HOME", "/home/user"],
  ["PATH", "/usr/bin"],
  ["ANTHROPIC_API_KEY", CALLER_SECRET],
]);
/** A plan with a wrapper first, the launch a capped seat has on Linux. */
const PLAN: JsonValue = {
  ok: true,
  result: {
    seat: SEAT,
    token: SEAT_TOKEN,
    argv: [...WRAPPER, PROGRAM, ...PROGRAM_ARGS],
    env: Object.fromEntries([
      ["SEATD_SEAT", SEAT],
      ["SEATD_SEAT_TOKEN", SEAT_TOKEN],
    ]),
    scope: SCOPE,
  },
};

interface Scene {
  readonly daemon: StandIn;
  readonly host: Host;
  readonly deps: PipeRunDeps;
  readonly lines: string[];
}

/** Runs `body` against a daemon of its own, which it ends after, since integration tests run side by side. */
async function inScene(
  script: Partial<Script>,
  body: (scene: Scene) => Promise<void>,
  env: Readonly<Record<string, string>> = CALLER_ENV,
): Promise<void> {
  const daemon = await standIn({ pipeSpawn: PLAN, ...script });
  try {
    await body({ daemon, ...hostDeps(env) });
  } finally {
    daemon.end();
  }
}

/** Waits until `predicate` holds, looking again after each short pause, for a few seconds at most. */
async function until(predicate: () => boolean, what: string, triesLeft: number = UNTIL_TRIES): Promise<void> {
  if (predicate()) {
    return;
  }
  if (triesLeft === 0) {
    throw new Error(`never happened: ${what}`);
  }
  await Bun.sleep(UNTIL_PAUSE_MS);
  await until(predicate, what, triesLeft - 1);
}

function argvFor(root: string): readonly string[] {
  return ["--root", root, "--name", SEAT, "--group", GROUP, "--", PROGRAM, ...PROGRAM_ARGS];
}

/** A running seat registered with the daemon at `root`, on a connection it has not made yet. */
function localRegistration(root: string): Registration {
  return {
    plan: { seat: SEAT, token: "tok", argv: [], env: {}, scope: undefined },
    executable: "/opt/claude",
    args: [],
    group: undefined,
    root,
    hostSession: undefined,
    client: undefined,
    pid: 1,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
}

/** A connection to the daemon at `root`. */
async function connected(deps: PipeRunDeps, root: string): Promise<SeatdClient> {
  const made = await deps.connect(root);
  if (!made.ok) {
    throw new Error("the stand-in daemon refused a connection");
  }
  return made.value;
}

export type { Scene };
export {
  argvFor,
  CALLER_ENV,
  CALLER_SECRET,
  connected,
  GROUP,
  inScene,
  localRegistration,
  PLAN,
  PROGRAM,
  PROGRAM_ARGS,
  PROGRAM_EXIT,
  SCOPE,
  SEAT,
  SEAT_TOKEN,
  until,
  WRAPPER,
};
