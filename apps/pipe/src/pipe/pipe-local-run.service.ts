import { modelSwitchesOf, type PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { initialLaunchArgvOf, nativeAdapterOf } from "./pipe-model-launch.policy.ts";
import { attachRelayedProgram, endWithoutSeat, exitCodeOf } from "./pipe-relayed-run.service.ts";
import type { PipeChild, PipeRunDeps } from "./pipe-run.types.ts";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";
import { loadLocalSwitches } from "./pipe-switch-routes.service.ts";
import { withTranslatorArgs } from "./pipe-translator-args.policy.ts";
import { startRelay } from "./pipe-turns.service.ts";

const USAGE_EXIT = 2;
const NOT_FOUND_EXIT = 127;

function launchFailure(deps: PipeRunDeps, argv: readonly string[], error: unknown): number {
  deps.err(`seatd-pipe: ${argv[0] ?? ""} could not be started: ${String(error)}`);
  return NOT_FOUND_EXIT;
}

/** A plain program with no Desktop, harness map or recorder needs only the shared child stream. */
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
      nativeAdapter: nativeAdapterOf(argv, deps.self(), modelSwitchesOf(plan)),
      isStdoutRelayed,
    });
  } catch (error) {
    return launchFailure(deps, argv, error);
  }
  const attached = attachRelayedProgram(deps, {
    ...input,
    plan,
    client: undefined,
    child,
    planned: argv,
    isStdoutRelayed,
  });
  const { program, relay } = attached;
  deps.onSignal((signal) => program.signal(signal));
  if (relay !== undefined) {
    startRelay(attached.deps, relay);
  }
  program.allowSwaps();
  return await endWithoutSeat(attached);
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
  const usesMap = isDesktop || options.harnessMap !== undefined;
  let switches: Awaited<ReturnType<typeof loadLocalSwitches>> = [];
  if (usesMap) {
    switches = await loadLocalSwitches(deps, options.harnessMap);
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

export { launchFailure, NOT_FOUND_EXIT, runLocal, USAGE_EXIT };
