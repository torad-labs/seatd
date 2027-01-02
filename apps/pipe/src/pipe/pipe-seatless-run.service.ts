import { PROGRAM_ENV_VARIABLE } from "@seatd/host/scope-variables";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Environment } from "@seatd/protocol/variable-names";
import { launchRecorded } from "../stream/pipe-stream-launch.service.ts";
import { launchFailure, NOT_FOUND_EXIT, USAGE_EXIT } from "./pipe-local-run.service.ts";
import { notFoundTextOf } from "./pipe-model-launch.policy.ts";
import type { PipeOptions } from "./pipe-options.policy.ts";
import { exitCodeOf } from "./pipe-relayed-run.service.ts";
import type { ChildExit, OwnGroup, PipeChild, PipeLaunchDeps, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * `seatd-pipe --no-seat`: a program that whoever starts the launcher runs for itself, as the workflow coordinator runs
 * a stream command, a policy runner or a confined step. The launcher is the pipe and nothing else. It asks no daemon,
 * adds nothing to what the program is given, and its journal is the only thing it leaves. Nobody reaches the program
 * from outside, so it has no sockets.
 */

/** A stop that came just before the program was in the group reached the launcher alone. It is heard within this. */
const STARTING_MS = 50;
/** How often a launch that ends with its starter looks whether that is still there. */
const STARTER_LOOK_MS = 250;

function stringsOf(variables: Readonly<Record<string, unknown>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(variables).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/**
 * The environment the program gets: the one its starter wrote down for it, or else the launcher's own. Undefined when
 * what was written down is not one.
 */
function programEnvOf(env: Environment): Record<string, string> | undefined {
  const { [PROGRAM_ENV_VARIABLE]: written, ...own } = env;
  if (written === undefined) {
    return stringsOf(own);
  }
  let given: JsonValue;
  try {
    given = JSON.parse(written);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (isJsonObjectValue(given) && Object.values(given).every((value) => typeof value === "string")) {
    return stringsOf(given);
  }
}

/** Ends what is left of the program. What could not be ended is said, and is then its starter's to end. */
async function endGroup(deps: PipeRunDeps, group: OwnGroup): Promise<void> {
  try {
    await group.endOthers();
  } catch (error: unknown) {
    deps.err(`seatd-pipe: what the program left running was not ended: ${String(error)}`);
  }
}

/**
 * Ends the program when the launcher is told to stop, or once its starter is gone. The program itself is ended by name,
 * since one that leads a group of its own, as every program on a terminal does, is not in the launcher's. Answers how
 * to leave it be.
 */
function endTogether(
  deps: PipeRunDeps,
  group: OwnGroup,
  ends: { child: PipeChild; starter: number },
): () => void {
  let isOver = false;
  let cancelLook = (): void => undefined;
  const end = (): void => {
    isOver = true;
    cancelLook();
    ends.child.signal("SIGKILL");
    void endGroup(deps, group).catch((error: unknown) => deps.err(`seatd-pipe: ${String(error)}`));
  };
  const look = (): void => {
    if (group.isStartedBy(ends.starter)) {
      cancelLook = deps.timer.after(STARTER_LOOK_MS, look);
    } else {
      end();
    }
  };
  const release = deps.onSignal(() => {
    if (!isOver) {
      end();
    }
  });
  look();
  return (): void => {
    isOver = true;
    cancelLook();
    release();
  };
}

/**
 * Hands the program the stops the launcher is sent. A starter that stops the launcher's whole group has reached the
 * program already, and a second stop would cut short what it does on the first. The launcher may hear of that stop only
 * after it ended the program, with the program's last words still to pass on. So one stop heard after the end is taken
 * to be that one, and the next is the launcher's own.
 */
function passStops(asked: PipeOptions, deps: PipeRunDeps, child: PipeChild): () => void {
  if (asked.isStoppedAsGroup !== true || deps.ownGroup === undefined) {
    return deps.onSignal((signal) => child.signal(signal));
  }
  let isHeardByBoth = false;
  let isOver = false;
  const cancel = deps.timer.after(STARTING_MS, () => {
    isHeardByBoth = true;
  });
  const release = deps.onSignal((signal) => {
    if (isOver) {
      release();
    } else if (!isHeardByBoth) {
      child.signal(signal);
    }
  });
  return (): void => {
    cancel();
    isOver = true;
  };
}

/** The program's end, and with `endWith` the end of everything it started. */
async function followed(asked: PipeOptions, deps: PipeRunDeps, child: PipeChild): Promise<ChildExit> {
  const { ownGroup } = deps;
  if (asked.endWith === undefined || ownGroup === undefined) {
    const release = passStops(asked, deps, child);
    const exit = await child.exited;
    release();
    return exit;
  }
  const leave = endTogether(deps, ownGroup, { child, starter: Number(asked.endWith) });
  const exit = await child.exited;
  leave();
  await endGroup(deps, ownGroup);
  return exit;
}

async function runSeatless(asked: PipeOptions, launcher: PipeLaunchDeps): Promise<number> {
  const env = programEnvOf(launcher.env);
  if (env === undefined) {
    launcher.err(`seatd-pipe: ${PROGRAM_ENV_VARIABLE} is not a JSON object of strings`);
    return USAGE_EXIT;
  }
  if (asked.endWith !== undefined && launcher.ownGroup === undefined) {
    launcher.err("seatd-pipe: --end-with needs a launcher started as the leader of its own process group");
    return USAGE_EXIT;
  }
  const cwd = asked.programCwd ?? launcher.cwd;
  return await launchRecorded(asked, { ...launcher, cwd }, async (_options, deps) => {
    deps.guardStops();
    const executable = deps.resolve(asked.command, { cwd, path: env.PATH });
    if (executable === undefined) {
      deps.err(notFoundTextOf(asked.command));
      return NOT_FOUND_EXIT;
    }
    const argv = [executable, ...asked.args];
    let child: PipeChild;
    try {
      child = deps.start(argv, { cwd, env });
    } catch (error) {
      return launchFailure(deps, argv, error);
    }
    return exitCodeOf(deps, await followed(asked, deps, child));
  });
}

export { runSeatless };
