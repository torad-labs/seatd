import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { switchForModel } from "@seatd/pipe-plan/model-switch";
import {
  modelSwitchesOf,
  type PipeModelSwitch,
  type PipeSpawnResult,
} from "@seatd/protocol/verb-pipe-seat-results";
import {
  type InitialProgram,
  initialActiveSwitchOf,
  initialProgramOf,
  modelOfArgs,
  returnArgs,
  translatorArgvOf,
  withResume,
  withSessionId,
} from "./pipe-model-switch.policy.ts";
import { withPermissionMode } from "./pipe-permission-mode.policy.ts";

/*
 * Launch argv derivation for `seatd-pipe` model switches: splits the containment wrapper from the planned
 * command and routes initial launches whose `--model` belongs to a translator straight onto that translator.
 */

const ACP_MODE_FLAG = "--acp";
/** The translator's own hook for `agy`, started by `agy` itself (`acp/acp-launch-witness.adapter.ts`). */
const ACP_LAUNCH_HOOK_FLAG = "--acp-launch-hook";
/** The translator's own answer to a launch shim that asks for its start (`acp/acp-launch-start.adapter.ts`). */
const ACP_LAUNCH_START_FLAG = "--acp-launch-start";

/** Match a bridge executable before interpreting its mode flag; a plain program can have a flag of the same name. */
function usesAcpMode(
  command: readonly string[],
  options: { readonly self: SelfCommand; readonly switches: readonly PipeModelSwitch[] },
): boolean {
  const [executable, ...args] = command;
  const { self, switches } = options;
  if (
    executable !== self.path &&
    executable?.split("/").at(-1) !== "seatd-pipe" &&
    !switches.some((entry) => entry.translator === executable)
  ) {
    return false;
  }
  if (self.leadingArgs.every((word, index) => args[index] === word)) {
    return args[self.leadingArgs.length] === ACP_MODE_FLAG;
  }
  return args[0] === ACP_MODE_FLAG;
}

function wrapperOf(plan: PipeSpawnResult, executable: string, args: readonly string[]): readonly string[] {
  const at = plan.argv.length - args.length - 1;
  if (at >= 0 && plan.argv[at] === executable) {
    return plan.argv.slice(0, at);
  }
  return [];
}

/**
 * Rewrites the first launch onto a matching translator directly when the caller started the plain program with a
 * `--model=<prefix>...` argument, keeping containment and any extra appended flags intact.
 */
function initialLaunchArgvOf(
  plan: PipeSpawnResult,
  options: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly extraSuffix: readonly string[];
  },
): readonly string[] {
  const switches = modelSwitchesOf(plan);
  const [firstSwitch] = switches;
  if (firstSwitch === undefined) {
    return [...plan.argv, ...options.extraSuffix];
  }
  const initial = initialProgramOf({
    executable: options.executable,
    args: options.args,
    standInFlag: firstSwitch.standInFlag,
  });
  const matched: PipeModelSwitch | undefined = switchForModel(switches, modelOfArgs(options.args));
  if (initial.isTranslating || matched === undefined) {
    return [...plan.argv, ...options.extraSuffix];
  }
  return translatorArgvOf({
    wrapper: wrapperOf(plan, options.executable, options.args),
    settings: matched,
    plainExecutable: options.executable,
    args: [...options.args, ...options.extraSuffix],
  });
}

/** The native target stays the same across replacements, even if a translator starts first. */
function isNativeDesktopProgram(input: {
  readonly executable: string;
  readonly args: readonly string[];
  readonly plan: PipeSpawnResult;
}): boolean {
  const switches = modelSwitchesOf(input.plan);
  const [first] = switches;
  if (first === undefined) {
    return true;
  }
  const initial = initialProgramOf({
    executable: input.executable,
    args: input.args,
    standInFlag: first.standInFlag,
  });
  return initialActiveSwitchOf(switches, initial) === undefined;
}

/** `args` without `ending` when they end with it. */
function withoutEnding(args: readonly string[], ending: readonly string[]): readonly string[] {
  const at = args.length - ending.length;
  if (ending.length === 0 || at < 0 || !ending.every((word, index) => args[at + index] === word)) {
    return args;
  }
  return args.slice(0, at);
}

/** Build a replacement from the saved plain argv; only a translator route adds the translator prefix. */
function replacementArgvOf(
  launch: {
    readonly wrapper: readonly string[];
    readonly initial: InitialProgram;
    readonly sessionId: string | undefined;
    /** The mode the session moved to since the first launch, by Desktop's word or the program's, when it moved. */
    readonly permissionMode: string | undefined;
    /** The one-time bypass arguments the first launch ended with (32-pipe-seats.md section 3), when it had any. */
    readonly firstLaunchSuffix: readonly string[];
  },
  target: {
    readonly model: string;
    readonly nextSwitch: PipeModelSwitch | undefined;
    readonly isFreshSession: boolean;
  },
): readonly string[] {
  const { wrapper, initial, sessionId } = launch;
  const { model, nextSwitch, isFreshSession } = target;
  let { plainArgs } = initial;
  if (launch.permissionMode !== undefined) {
    // A mode set since supersedes the first launch's bypass, whatever flags a profile spells that bypass with.
    plainArgs = withoutEnding(plainArgs, launch.firstLaunchSuffix);
  }
  let args = returnArgs(plainArgs, model, sessionId, { isFreshSession });
  if (launch.permissionMode !== undefined) {
    args = withPermissionMode(args, launch.permissionMode);
  }
  if (nextSwitch !== undefined) {
    return translatorArgvOf({
      wrapper,
      settings: nextSwitch,
      plainExecutable: initial.plainExecutable,
      args,
    });
  }
  return [...wrapper, initial.plainExecutable, ...args];
}

/** Builds rollback argv for the previous program when starting a model-switch replacement fails. */
function rollbackArgvOf(
  launch: Parameters<typeof replacementArgvOf>[0],
  target: {
    readonly model: string | undefined;
    readonly previousSwitch: PipeModelSwitch | undefined;
    readonly isFreshSession: boolean;
  },
): readonly string[] {
  if (target.model !== undefined) {
    return replacementArgvOf(launch, {
      model: target.model,
      nextSwitch: target.previousSwitch,
      isFreshSession: target.isFreshSession,
    });
  }
  const { wrapper, initial, sessionId } = launch;
  let { plainArgs } = initial;
  if (launch.permissionMode !== undefined) {
    plainArgs = withoutEnding(plainArgs, launch.firstLaunchSuffix);
  }
  let args = [...plainArgs];
  if (sessionId !== undefined) {
    if (target.isFreshSession) {
      args = withSessionId(args, sessionId);
    } else {
      args = withResume(args, sessionId);
    }
  }
  if (launch.permissionMode !== undefined) {
    args = withPermissionMode(args, launch.permissionMode);
  }
  if (target.previousSwitch !== undefined) {
    return translatorArgvOf({
      wrapper,
      settings: target.previousSwitch,
      plainExecutable: initial.plainExecutable,
      args,
    });
  }
  return [...wrapper, initial.plainExecutable, ...args];
}

export {
  ACP_LAUNCH_HOOK_FLAG,
  ACP_LAUNCH_START_FLAG,
  ACP_MODE_FLAG,
  initialLaunchArgvOf,
  isNativeDesktopProgram,
  replacementArgvOf,
  rollbackArgvOf,
  usesAcpMode,
  wrapperOf,
};
