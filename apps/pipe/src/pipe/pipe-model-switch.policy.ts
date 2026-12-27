import { type PipeModelSwitch, switchForModel } from "@seatd/pipe-plan/model-switch";
import { sessionSelectorsOf } from "../acp/acp-claude-flags.policy.ts";
import { topLevelStringOf } from "./pipe-json-field.policy.ts";

/*
 * `seatd-pipe`'s model switch (docs/architecture.md section 2.1): Claude Desktop writes a `set_model` control line on the
 * running program's input when a person picks a model. A model whose name shares the profile's prefix belongs to the
 * translator, and every other belongs to the plain program. Pure decisions live here: parsing the control line,
 * detecting whether the launch began on the translator already, deciding whether a model crosses programs, and
 * building the argv for either side.
 */

/** Prefixes Desktop writes for control requests and responses, regardless of key order. */
const CONTROL_PREFIXES = [
  '{"type":"control_request"',
  '{"type":"control_response"',
  '{"type":"control_cancel_request"',
  '{"request_id":',
  '{"request":',
  '{"response":',
] as const;

const MODEL_FLAG = "--model";
const RESUME_FLAG = "--resume";
const SESSION_ID_FLAG = "--session-id";
const REWIND_FLAGS = ["--resume-session-at", "--resume-drops-turn"];
const FLAG_AND_VALUE_LEN = 2;

/** What program the seat began on: plain, or already the translator standing in for `plainExecutable`. */
interface InitialProgram {
  readonly isTranslating: boolean;
  readonly plainExecutable: string;
  readonly plainArgs: readonly string[];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function controlRequestOf(line: string): Readonly<Record<string, unknown>> | undefined {
  // Read by its own `type` first: a user message megabytes long is not parsed whole to learn it is no request.
  if (topLevelStringOf(line, "type") !== "control_request") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!isRecord(parsed) || parsed.type !== "control_request") {
    return undefined;
  }
  const { request } = parsed;
  if (!isRecord(request)) {
    return undefined;
  }
  return request;
}

/** Whether `line` is a Desktop `initialize` control request that must be replayed after a swap. */
function isInitializeControlLine(line: string): boolean {
  return controlRequestOf(line)?.subtype === "initialize";
}

/** What a control line asks, when it is a `set_model` request: the model chosen. */
function modelOfControlLine(line: string): string | undefined {
  const request = controlRequestOf(line);
  if (request === undefined) {
    return undefined;
  }
  const { subtype, model } = request;
  if (subtype !== "set_model" || typeof model !== "string" || model.length === 0) {
    return undefined;
  }
  return model;
}

/** Whether a control line moves the session to another folder. */
function isMoveLine(line: string): boolean {
  return controlRequestOf(line)?.subtype === "set_cwd";
}

/** What a control line asks, when it is a `set_permission_mode` request: the mode chosen. */
function permissionModeOfControlLine(line: string): string | undefined {
  const request = controlRequestOf(line);
  if (request === undefined) {
    return undefined;
  }
  const { subtype, mode } = request;
  if (subtype !== "set_permission_mode" || typeof mode !== "string" || mode.length === 0) {
    return undefined;
  }
  return mode;
}

/**
 * The stand-in flag separates the translator's invocation from the plain executable and its argv.
 * Only the suffix belongs to the plain program (the inverse of `translatorArgvOf`).
 */
function initialProgramOf(input: {
  readonly executable: string;
  readonly args: readonly string[];
  readonly standInFlag: string;
}): InitialProgram {
  const { executable, args, standInFlag } = input;
  const attached = `${standInFlag}=`;
  for (const [index, arg] of args.entries()) {
    if (arg.startsWith(attached)) {
      const target = arg.slice(attached.length);
      if (target.startsWith("/")) {
        return {
          isTranslating: true,
          plainExecutable: target,
          plainArgs: args.slice(index + 1),
        };
      }
    }
    if (arg === standInFlag) {
      const target = args[index + 1];
      if (target?.startsWith("/") === true) {
        return {
          isTranslating: true,
          plainExecutable: target,
          plainArgs: args.slice(index + FLAG_AND_VALUE_LEN),
        };
      }
    }
  }
  return { isTranslating: false, plainExecutable: executable, plainArgs: args };
}

/** Replaces `--model` in either spelling, or appends `--model=<model>` when the launch named none. */
function withModel(args: readonly string[], model: string): string[] {
  const replaced = [...args];
  for (const [index, arg] of replaced.entries()) {
    if (arg === MODEL_FLAG && index + 1 < replaced.length) {
      replaced[index + 1] = model;
      return replaced;
    }
    if (arg.startsWith(`${MODEL_FLAG}=`)) {
      replaced[index] = `${MODEL_FLAG}=${model}`;
      return replaced;
    }
  }
  return [...replaced, `${MODEL_FLAG}=${model}`];
}

function flagValueAt(args: readonly string[], index: number, flag: string): string | undefined {
  const arg = args[index];
  if (arg === undefined) {
    return undefined;
  }
  if (arg === flag) {
    const value = args[index + 1];
    if (value !== undefined && value.length > 0) {
      return value;
    }
    return undefined;
  }
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/** The model named on argv, from `--model <m>` or `--model=<m>`, when present. */
function modelOfArgs(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const value = flagValueAt(args, index, MODEL_FLAG);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * The session the launch runs: the one its `--resume` names, or else its `--session-id`, in either spelling. They are
 * read as the translator this launcher starts reads them (`sessionSelectorsOf`), a flag given twice included, so the
 * session the launcher hands on at a clear is the very one its translator recorded its commands for.
 */
function sessionIdOf(args: readonly string[]): string | undefined {
  const selectors = sessionSelectorsOf(args);
  return selectors.resume ?? selectors.sessionId;
}

function withoutRewind(args: readonly string[]): string[] {
  return args.filter((arg, index) => {
    if (arg === "--fork-session" || REWIND_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) {
      return false;
    }
    return arg.startsWith("-") || !REWIND_FLAGS.includes(args[index - 1] ?? "");
  });
}

function withSessionFlag(args: readonly string[], flag: string, session: string): string[] {
  const next: string[] = [];
  let hasFlag = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === RESUME_FLAG || arg === SESSION_ID_FLAG) {
      hasFlag = true;
      next.push(`${flag}=${session}`);
      index += 1;
    } else if (arg.startsWith(`${RESUME_FLAG}=`) || arg.startsWith(`${SESSION_ID_FLAG}=`)) {
      hasFlag = true;
      next.push(`${flag}=${session}`);
    } else {
      next.push(arg);
    }
  }
  if (!hasFlag) {
    next.push(`${flag}=${session}`);
  }
  return next;
}

/** Ensures the swapped-in program resumes `session`, turning `--session-id` into `--resume` or appending it. */
function withResume(args: readonly string[], session: string): string[] {
  // Until the child reports a distinct id, dropping a requested fork would resume its parent.
  // Once it does, replaying the checkpoint would discard the fork's turns.
  const original = sessionSelectorsOf(args);
  if (original.isFork && (original.resume ?? original.sessionId) === session) {
    return withSessionFlag(args, RESUME_FLAG, session);
  }
  return withSessionFlag(withoutRewind(args), RESUME_FLAG, session);
}

/** Pins a fresh swap to `session` without any previous conversation's rewind. */
function withSessionId(args: readonly string[], session: string): string[] {
  const fresh = withoutRewind(args).filter((arg) => arg !== "--continue");
  return withSessionFlag(fresh, SESSION_ID_FLAG, session);
}

/** The arguments a swapped-in program starts by: model updated and, when known, resuming or pinning `session`. */
function returnArgs(
  args: readonly string[],
  model: string,
  session: string | undefined,
  options?: { readonly isFreshSession?: boolean },
): string[] {
  let base = args;
  if (session !== undefined) {
    if (options?.isFreshSession === true) {
      base = withSessionId(args, session);
    } else {
      base = withResume(args, session);
    }
  }
  return withModel(base, model);
}

/** Builds the translator argv with containment wrapper, optional leading translator args, and stand-in flag. */
function translatorArgvOf(options: {
  readonly wrapper: readonly string[];
  readonly settings: PipeModelSwitch;
  readonly plainExecutable: string;
  readonly args: readonly string[];
}): readonly string[] {
  const leading = options.settings.translatorArgs ?? [];
  return [
    ...options.wrapper,
    options.settings.translator,
    ...leading,
    `${options.settings.standInFlag}=${options.plainExecutable}`,
    ...options.args,
  ];
}

/** Determines which translator (if any) owns the initial launch before any `set_model` arrives. */
function initialActiveSwitchOf(
  switches: readonly PipeModelSwitch[],
  initial: InitialProgram,
): PipeModelSwitch | undefined {
  const byModel = switchForModel(switches, modelOfArgs(initial.plainArgs));
  if (byModel !== undefined) {
    return byModel;
  }
  if (initial.isTranslating) {
    return switches[0];
  }
  return undefined;
}

export type { InitialProgram };
export {
  CONTROL_PREFIXES,
  initialActiveSwitchOf,
  initialProgramOf,
  isInitializeControlLine,
  isMoveLine,
  modelOfArgs,
  modelOfControlLine,
  permissionModeOfControlLine,
  returnArgs,
  sessionIdOf,
  translatorArgvOf,
  withModel,
  withResume,
  withSessionId,
};
