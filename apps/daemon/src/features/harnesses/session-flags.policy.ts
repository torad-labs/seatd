import { optionsOf, withOptions } from "#kernel/option-args.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { type CommandGrammar, sessionOfGrammar } from "./codex-session.policy.ts";
import type { FreshStart, HarnessSessions } from "./harness.types.ts";

/** How an argument chooses a session: an id flag with its value next or inline, or a switch. */
type SessionChoice = "idNext" | "idInline" | "idAttached" | "switch";

function sessionChoiceOf(arg: string, flags: SessionFlags): SessionChoice | undefined {
  if (flags.idFlags.includes(arg)) {
    return "idNext";
  }
  if (flags.attachedIdFlags?.some((flag) => arg.startsWith(flag) && arg.length > flag.length)) {
    return "idAttached";
  }
  if (flags.idFlags.some((flag) => arg.startsWith(`${flag}=`))) {
    return "idInline";
  }
  const isSwitch = flags.switches.some((flag) => arg === flag || arg.startsWith(`${flag}=`));
  if (isSwitch) {
    return "switch";
  }
  return undefined;
}

function withSession(template: readonly string[], sessionId: string): readonly string[] {
  return template.map((arg) => arg.replaceAll(SESSION_PLACEHOLDER, sessionId));
}

function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

/**
 * The id an argument holds where its template part has `{session}` in it: the one id that, put in for
 * every placeholder, gives the argument back, as `withSession` made it. Undefined when none does.
 */
function idInPart(arg: string, part: string): string | undefined {
  const literals = part.split(SESSION_PLACEHOLDER);
  const placeholders = literals.length - 1;
  const idLength = (arg.length - literals.join("").length) / placeholders;
  if (!Number.isInteger(idLength) || idLength <= 0) {
    return undefined;
  }
  const start = literals[0]?.length ?? 0;
  const id = arg.slice(start, start + idLength);
  if (part.replaceAll(SESSION_PLACEHOLDER, id) === arg) {
    return id;
  }
  return undefined;
}

/**
 * The id `{session}` stands for where the arguments end with the template, every placeholder standing
 * for the same id, as `withSession` puts it in; undefined when they do not end with it, or it names
 * none, a blank one, or a flag, as `--last` would where the template wants an id.
 */
function sessionAtEnd(args: readonly string[], template: readonly string[] | undefined): string | undefined {
  if (template === undefined || args.length < template.length) {
    return undefined;
  }
  const tail = args.slice(args.length - template.length);
  let found: string | undefined;
  for (const [index, part] of template.entries()) {
    const arg = tail[index] ?? "";
    if (part.includes(SESSION_PLACEHOLDER)) {
      const id = idInPart(arg, part);
      if (id === undefined || (found !== undefined && found !== id)) {
        return undefined;
      }
      found = id;
    } else if (arg !== part) {
      return undefined;
    }
  }
  if (found === undefined || isBlank(found) || found.startsWith("-")) {
    return undefined;
  }
  return found;
}

function idNamedAt(
  args: readonly string[],
  at: { readonly index: number; readonly flags: SessionFlags },
): string | undefined {
  const arg = args[at.index] ?? "";
  const choice = sessionChoiceOf(arg, at.flags);
  if (choice === "idInline") {
    return arg.slice(arg.indexOf("=") + 1);
  }
  if (choice === "idAttached") {
    const prefix = at.flags.attachedIdFlags?.find((flag) => arg.startsWith(flag));
    if (prefix !== undefined) {
      return arg.slice(prefix.length);
    }
  }
  const next = args[at.index + 1];
  if (choice === "idNext" && next !== undefined && !next.startsWith("-")) {
    return next;
  }
  return undefined;
}

function declaredSessionIn(args: readonly string[], flags: SessionFlags): string | undefined {
  if (args.some((arg) => flags.forkSwitches?.includes(arg))) {
    return undefined;
  }
  for (let index = 0; index < args.length; index += 1) {
    const named = idNamedAt(args, { index, flags });
    if (named !== undefined) {
      return named;
    }
  }
  return undefined;
}

/** Where a session id goes in a pin or resume template. */
const SESSION_PLACEHOLDER = "{session}";

/** A resume with no session id to continue, for a harness that only offers a picker then (docs/cli-reference.md §3.3). */
const PICKER_ONLY_RESUME = "picker-only resume is not automatable";

/** How a harness resumes: the argv with an id, and the argv without one. */
interface ResumeTemplates {
  /** Added to the options for a resume with an id, `{session}` replaced by it. Undefined: the harness never resumes. */
  readonly resume: readonly string[] | undefined;
  /** Added to the options for a resume with no id. Undefined: such a resume is refused as picker-only. */
  readonly continueArgs: readonly string[] | undefined;
}

/**
 * A harness's session rules as exact flags, the ones Codex and every configured profile use
 * (docs/harness-profiles.md section 3.1).
 */
interface SessionFlags extends ResumeTemplates {
  /** Added to the options of a fresh start whose declared args choose no session, `{session}` a new id. Undefined: never pinned. */
  readonly pin: readonly string[] | undefined;
  /** The flags that name a session in the next argument, unless that starts with `-`, or after `=`. */
  readonly idFlags: readonly string[];
  /** The flags that choose a session and take no value. */
  readonly switches: readonly string[];
  readonly isRunningSessionAsked: boolean;
  readonly attachedIdFlags?: readonly string[] | undefined;
  readonly forkSwitches?: readonly string[] | undefined;
  readonly grammar?: CommandGrammar | undefined;
}

/**
 * The resume a harness makes from its templates: the id put into `resume`, else `continueArgs` when no
 * id is given, else the picker-only refusal. Undefined when it has no `resume`, so it never resumes.
 */
function resumeFromTemplates(
  templates: ResumeTemplates,
): ((sessionId: string | undefined) => Result<readonly string[], string>) | undefined {
  const { resume, continueArgs } = templates;
  if (resume === undefined) {
    return undefined;
  }
  return (sessionId: string | undefined): Result<readonly string[], string> => {
    if (sessionId === undefined || isBlank(sessionId)) {
      if (continueArgs === undefined) {
        return err(PICKER_ONLY_RESUME);
      }
      return ok(continueArgs);
    }
    return ok(withSession(resume, sessionId));
  };
}

/**
 * The session rules of a harness described by exact flags. Declared args holding any of the flags keep
 * the operator's choice, so a fresh start pins nothing and runs the id they name, if any. A resume
 * drops them, with their values, before its own argv, since a harness that takes one session choice
 * would refuse two. A value is the argument after an id flag unless that starts with `-`, or what
 * follows its `=`. What follows a `--` is the program's operands: no choice is read there, none is dropped from
 * there, and a pin goes before it. The declared args are read, never changed.
 */
function sessionsFromFlags(flags: SessionFlags): HarnessSessions {
  const declaredSession = (extraArgs: readonly string[]): string | undefined =>
    declaredSessionIn(optionsOf(extraArgs), flags);
  const argsKeptOnResume = (extraArgs: readonly string[]): readonly string[] => {
    const options = optionsOf(extraArgs);
    const kept: string[] = [];
    let isValueNext = false;
    for (const arg of options) {
      const isValue = isValueNext && !arg.startsWith("-");
      isValueNext = false;
      if (!isValue) {
        const choice = sessionChoiceOf(arg, flags);
        if (choice === undefined) {
          kept.push(arg);
        }
        isValueNext = choice === "idNext";
      }
    }
    return [...kept, ...extraArgs.slice(options.length)];
  };
  const freshStart = (extraArgs: readonly string[], newSessionId: () => string): FreshStart => {
    if (optionsOf(extraArgs).some((arg) => sessionChoiceOf(arg, flags) !== undefined)) {
      return { extraArgs, runningSessionId: declaredSession(extraArgs) };
    }
    if (flags.pin === undefined) {
      return { extraArgs, runningSessionId: undefined };
    }
    const sessionId = newSessionId();
    return {
      extraArgs: withOptions(extraArgs, withSession(flags.pin, sessionId)),
      runningSessionId: sessionId,
    };
  };
  // A switch chooses a session the arguments do not name, so with one among them none is sure. A resume
  // or a pin this profile appends comes last of the options, with every other session choice dropped before it.
  const sessionOfLaunch = (args: readonly string[]): string | undefined => {
    if (flags.grammar !== undefined) {
      return sessionOfGrammar(args, flags.grammar);
    }
    const options = optionsOf(args);
    if (options.some((arg) => sessionChoiceOf(arg, flags) === "switch")) {
      return undefined;
    }
    const named =
      sessionAtEnd(options, flags.resume) ?? sessionAtEnd(options, flags.pin) ?? declaredSession(options);
    if (named === undefined || isBlank(named)) {
      return undefined;
    }
    return named;
  };
  return {
    freshStart,
    argsKeptOnResume,
    declaredSession,
    sessionOfLaunch,
    resume: resumeFromTemplates(flags),
    isRunningSessionAsked: flags.isRunningSessionAsked,
  };
}

export type { ResumeTemplates, SessionFlags };
export { SESSION_PLACEHOLDER, sessionsFromFlags };
