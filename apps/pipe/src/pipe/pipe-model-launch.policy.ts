import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { switchForModel } from "@seatd/pipe-plan/model-switch";
import {
  modelSwitchesOf,
  type PipeModelSwitch,
  type PipeSpawnResult,
} from "@seatd/protocol/verb-pipe-seat-results";
import { type LauncherIdentity, launcherFlagsOf } from "../acp/acp-launcher-identity.policy.ts";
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

const AGY_MODE_FLAG = "--agy";
const CODEX_MODE_FLAG = "--codex";
/** What the Desktop bridge for `agy` was started as before it was `--agy`; an old launcher still asks for it. */
const FORMER_AGY_MODE_FLAG = "--acp";
/** The translator's own hook for `agy`, started by `agy` itself (`acp/acp-launch-witness.adapter.ts`). */
const ACP_LAUNCH_HOOK_FLAG = "--acp-launch-hook";
/** The translator's own answer to a launch shim that asks for its start (`acp/acp-launch-start.adapter.ts`). */
const ACP_LAUNCH_START_FLAG = "--acp-launch-start";

/**
 * Where the named mode flag of a translator is among `command`'s words; none for any other program. The
 * bridge executable is matched before its mode flag is read: a plain program can have a flag of the same name.
 */
function modeAt(
  mode: string,
  command: readonly string[],
  options: { readonly self: SelfCommand; readonly switches: readonly PipeModelSwitch[] },
): number | undefined {
  const [executable, ...args] = command;
  const { self, switches } = options;
  if (
    executable !== self.path &&
    executable?.split("/").at(-1) !== "seatd-pipe" &&
    !switches.some((entry) => entry.translator === executable)
  ) {
    return undefined;
  }
  let at = 0;
  if (self.leadingArgs.every((word, index) => args[index] === word)) {
    at = self.leadingArgs.length;
  }
  if (args[at] !== mode) {
    return undefined;
  }
  return at + 1;
}

/** Select only from the planned translator and its own flags. A program argument named --codex is just data. */
function nativeAdapterOf(
  command: readonly string[],
  self: SelfCommand,
  switches: readonly PipeModelSwitch[],
): "codex" | "claude-stream" {
  if (modeAt(CODEX_MODE_FLAG, command, { self, switches }) !== undefined) {
    return "codex";
  }
  return "claude-stream";
}

function usesAgyMode(
  command: readonly string[],
  options: { readonly self: SelfCommand; readonly switches: readonly PipeModelSwitch[] },
): boolean {
  return modeAt(AGY_MODE_FLAG, command, options) !== undefined;
}

/**
 * `argv` with what the launcher says to an `agy` translator it starts (`acp/acp-launcher-identity.policy.ts`), among
 * the translator's own flags, right after its mode flag; `argv` as it is for any other program, which is told
 * nothing.
 */
function withLauncherFlags(
  argv: readonly string[],
  told: {
    readonly wrapper: readonly string[];
    readonly self: SelfCommand;
    readonly switches: readonly PipeModelSwitch[];
    /** Which process the launcher is; a launcher with none says nothing. */
    readonly launcher: LauncherIdentity | undefined;
    /** At a clear, the conversation the translator is begun in place of. */
    readonly succeeds?: string | undefined;
  },
): readonly string[] {
  const mode = modeAt(AGY_MODE_FLAG, argv.slice(told.wrapper.length), told);
  const flags = launcherFlagsOf(told);
  if (mode === undefined || flags.length === 0) {
    return argv;
  }
  const after = told.wrapper.length + mode + 1;
  return [...argv.slice(0, after), ...flags, ...argv.slice(after)];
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
    /** The launcher's own command, and which process it is, which it tells a translator it starts. */
    readonly self: SelfCommand;
    readonly launcher: LauncherIdentity | undefined;
  },
): readonly string[] {
  return withLauncherFlags(plannedArgvOf(plan, options), {
    wrapper: wrapperOf(plan, options.executable, options.args),
    self: options.self,
    switches: modelSwitchesOf(plan),
    launcher: options.launcher,
  });
}

function plannedArgvOf(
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
    /** The one-time bypass arguments the first launch ended with (docs/architecture.md section 3), when it had any. */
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

/**
 * What the launcher says of a command it cannot find. One asked for by the bridge's former flag is told the flag it
 * has now, and that the bridge is no ACP speaker: the flag is no alias, since a launcher that old knows none of what
 * the bridge is started with today.
 */
function notFoundTextOf(command: string): string {
  const text = `seatd-pipe: ${command}: command not found`;
  if (command !== FORMER_AGY_MODE_FLAG) {
    return text;
  }
  return `${text}. The Claude Desktop bridge for agy is ${AGY_MODE_FLAG}, and it does not speak ACP to agy.`;
}

export {
  ACP_LAUNCH_HOOK_FLAG,
  ACP_LAUNCH_START_FLAG,
  AGY_MODE_FLAG,
  CODEX_MODE_FLAG,
  initialLaunchArgvOf,
  isNativeDesktopProgram,
  nativeAdapterOf,
  notFoundTextOf,
  replacementArgvOf,
  rollbackArgvOf,
  usesAgyMode,
  withLauncherFlags,
  wrapperOf,
};
