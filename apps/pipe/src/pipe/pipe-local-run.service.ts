import { localSwitchesOf } from "@seatd/pipe-plan/local-plan";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import { readHarnessMap } from "./pipe-harness-map.adapter.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { initialLaunchArgvOf } from "./pipe-model-launch.policy.ts";
import { attachRelayedProgram, exitCodeOf } from "./pipe-relayed-run.service.ts";
import type { PipeChild, PipeRunDeps } from "./pipe-run.types.ts";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";
import { withTranslatorArgs } from "./pipe-translator-args.policy.ts";
import { startRelay } from "./pipe-turns.service.ts";

const DEFAULT_MAP = "~/.splice/state/desktop-harnesses.json";
const NOT_FOUND_EXIT = 127;

function launchFailure(deps: PipeRunDeps, argv: readonly string[], error: unknown): number {
  deps.err(`seatd-pipe: ${argv[0] ?? ""} could not be started: ${String(error)}`);
  return NOT_FOUND_EXIT;
}

/** Plain pass-through keeps the caller's original stdio and environment. */
async function runUnseated(deps: PipeRunDeps, argv: readonly string[]): Promise<number> {
  let child: PipeChild;
  try {
    const env = Object.fromEntries(
      Object.entries(deps.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    child = deps.start(argv, { cwd: deps.cwd, env });
  } catch (error) {
    return launchFailure(deps, argv, error);
  }
  deps.onSignal((signal) => child.signal(signal));
  return exitCodeOf(deps, await child.exited);
}

async function runLocalPlan(
  deps: PipeRunDeps,
  input: AdmitInput,
  options: {
    readonly plan: PipeSpawnResult;
    readonly isStdoutRelayed: boolean;
  },
): Promise<number> {
  const { plan, isStdoutRelayed } = options;
  const {
    executable,
    options: { args },
  } = input;
  const argv = initialLaunchArgvOf(plan, {
    executable,
    args,
    extraSuffix: [],
    self: deps.self(),
    launcher: deps.launcher,
  });
  let child: PipeChild;
  try {
    child = deps.start(argv, {
      cwd: deps.cwd,
      env: seatEnvOf(deps.env, plan),
      isRelayed: true,
      isStdoutRelayed,
    });
  } catch (error) {
    return launchFailure(deps, argv, error);
  }
  const {
    deps: activeDeps,
    registration,
    program,
    relay,
    childSeats,
    recorder,
    drainOutput,
  } = attachRelayedProgram(deps, {
    ...input,
    plan,
    client: undefined,
    child,
    planned: argv,
    isStdoutRelayed,
  });
  deps.onSignal((signal) => program.signal(signal));
  if (relay !== undefined) {
    startRelay(activeDeps, relay);
  }
  program.allowSwaps();
  const exit = await program.exited;
  registration.isDone = true;
  childSeats?.stop();
  await drainOutput();
  await recorder?.finish();
  return exitCodeOf(deps, exit);
}

async function loadLocalSwitches(
  deps: PipeRunDeps,
  harnessMap: string | undefined,
): Promise<ReturnType<typeof localSwitchesOf>["switches"]> {
  const file = harnessMap ?? DEFAULT_MAP;
  const map = await readHarnessMap(file, deps.env.HOME);
  if (map.kind === "absent") {
    deps.err(`seatd-pipe: harness map ${file} is missing; using built-in switches`);
  } else if (map.kind === "unusable") {
    deps.err(`seatd-pipe: harness map ${file}: ${map.reason}; using built-in switches`);
  }
  const { switches, notes } = localSwitchesOf(map, deps.self());
  if (notes.length > 0) {
    deps.err(`seatd-pipe: harness map ${file}: ${notes.join("; ")}`);
  }
  return switches;
}

async function runLocal(deps: PipeRunDeps, input: AdmitInput): Promise<number> {
  const { options, executable } = input;
  const argv = [executable, ...options.args];
  const isDesktop = hostSessionOf(deps.env) !== undefined;
  const hasRecordOutput = (isDesktop && deps.desktop !== undefined) || deps.writeStdout !== undefined;
  const isRecorded = options.record !== undefined && deps.appendRecordLine !== undefined && hasRecordOutput;
  const isStdoutRelayed = (isDesktop && deps.desktop !== undefined) || isRecorded;
  if (!isDesktop && options.harnessMap === undefined && !isRecorded) {
    return await runUnseated(deps, argv);
  }
  let switches: ReturnType<typeof localSwitchesOf>["switches"] = [];
  if (isDesktop || options.harnessMap !== undefined) {
    switches = await loadLocalSwitches(deps, options.harnessMap);
  }
  if (switches.length === 0 && !isRecorded) {
    return await runUnseated(deps, argv);
  }
  const plan = withTranslatorArgs(
    {
      seat: "",
      token: "",
      scope: undefined,
      argv,
      env: {},
      modelSwitches: switches.map((entry) => entry.modelSwitch),
    },
    // No daemon holds this program, so its bridge decides by its own environment what its record names.
    { options, hasPeerSocketCapability: false },
  );
  return await runLocalPlan(deps, input, { plan, isStdoutRelayed });
}

export { runLocal, runUnseated };
