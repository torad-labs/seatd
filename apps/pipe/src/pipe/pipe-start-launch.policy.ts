import { isHostSession } from "@seatd/protocol/host-session";
import { modelOfArgs, withModel } from "./pipe-model-switch.policy.ts";
import type { KeptIntent, StartClaim, StartIntent } from "./pipe-start-intent.policy.ts";
import {
  effortFor,
  effortOfArgs,
  isSameModel,
  pickerFormOf,
  pickerModelsOf,
  resolveModel,
  windowTagOf,
  withEffort,
} from "./pipe-start-model.policy.ts";

/*
 * How the launcher of a session Claude Desktop has just started finds the intent left for it and starts its program
 * by it (32-pipe-seats.md section 2.1, `pipe-start-intent.policy.ts`): Desktop names the new session's process by
 * the title the `start_session` call gave and hands it the notes folder of the session that started it, or of the
 * first session of its line, so an intent is taken only by a launch with its title and of its writer's family.
 */

const NOTES_FOLDER = "/side-session-notes/";
const ADD_DIR_FLAG = "--add-dir";
const RESUME_FLAG = "--resume";
/** A title this long is one title even where Desktop cut one of its two copies short. */
const CUT_TITLE_LENGTH = 24;

/**
 * A title as it compares: Desktop cleans a title before it shows it and again before it names the session's
 * process, so both copies are brought to one form (quotes, line breaks, control characters and spacing).
 */
function titleKeyOf(title: string): string {
  return title
    .replaceAll("`", "'")
    .replaceAll("session_id", "session id")
    .replaceAll("⏎", " ")
    .replaceAll(/\p{Cc}+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

/** Whether two titles name one session: the same once cleaned, or one of them the other cut short. */
function isSameTitle(one: string, other: string): boolean {
  const [short, long] = [titleKeyOf(one), titleKeyOf(other)].sort(
    (left, right) => left.length - right.length,
  );
  if (short === undefined || long === undefined || short.length === 0) {
    return false;
  }
  return short === long || (short.length >= CUT_TITLE_LENGTH && long.startsWith(short));
}

/** The sessions whose notes folder a launch was given: the session that started it, or the first of its line. */
function notesSessionsOf(args: readonly string[]): readonly string[] {
  return args.flatMap((arg, index) => {
    let folder: string | undefined;
    if (arg === ADD_DIR_FLAG) {
      folder = args[index + 1];
    } else if (arg.startsWith(`${ADD_DIR_FLAG}=`)) {
      folder = arg.slice(ADD_DIR_FLAG.length + 1);
    }
    const at = folder?.indexOf(NOTES_FOLDER) ?? -1;
    const session = folder?.slice(at + NOTES_FOLDER.length).split("/")[0];
    if (at < 0 || session === undefined || !isHostSession(session)) {
      return [];
    }
    return [session];
  });
}

/** Whether a launch starts a session for the first time: one that resumes has had its first turn. */
function isFirstLaunch(args: readonly string[]): boolean {
  return !args.some((arg) => arg === RESUME_FLAG || arg.startsWith(`${RESUME_FLAG}=`));
}

/**
 * The intent left for the session a launch starts: one for its title, written by another session of the family the
 * launch's notes folder names, the one whose writer that folder names before any other, and the newest of those.
 */
function intentFor(
  kept: readonly KeptIntent[],
  launch: { readonly child: string; readonly title: string; readonly notes: readonly string[] },
): KeptIntent | undefined {
  const rank = (candidate: KeptIntent): number => Number(launch.notes.includes(candidate.intent.asker));
  return kept
    .filter(
      ({ intent }) =>
        intent.asker !== launch.child &&
        launch.notes.some((session) => intent.family.includes(session)) &&
        isSameTitle(intent.title, launch.title),
    )
    .sort((left, right) => rank(right) - rank(left) || right.intent.madeAtMs - left.intent.madeAtMs)[0];
}

/** The model an intent asks a launch for: the picker's id for it, with the context-window tag it was asked with. */
function askedModelOf(intent: StartIntent, args: readonly string[]): string | undefined {
  if (intent.model === undefined) {
    return undefined;
  }
  const listed = resolveModel(intent.model, pickerModelsOf(args));
  if (listed === undefined) {
    return undefined;
  }
  return `${listed}${windowTagOf(intent.model)}`;
}

/**
 * A launch's arguments with an intent's model and effort in place of Desktop's, and what was put there. Each is put
 * only where Desktop left the caller's own, the sign that it dropped what was asked: any other value is one a
 * person picked for the session, on its card, and stays. A model is put under the name it was asked by, its
 * context-window tag kept: the tag is how a caller asks for the window. One asked without a tag starts without
 * one, since the launch does not say which window Desktop gives that model, and takes Desktop's own form when the
 * caller's launcher has Desktop record the model. An intent that may not be applied changes nothing.
 */
function launchWith(
  intent: StartIntent,
  args: readonly string[],
): {
  readonly args: readonly string[];
  readonly claim: Omit<StartClaim, "asker" | "child" | "expiresAtMs">;
} {
  const launched = modelOfArgs(args);
  const asked = askedModelOf(intent, args);
  let next = args;
  let setModel: string | undefined;
  let setEffort: string | undefined;
  const isModelDesktops = launched === undefined || isSameModel(launched, intent.askerModel);
  if (intent.canApply && asked !== undefined && isModelDesktops && !isSameModel(launched, asked)) {
    next = withModel(next, asked);
    setModel = asked;
  }
  const model = modelOfArgs(next);
  const launchedEffort = effortOfArgs(next);
  const isEffortDesktops = launchedEffort === undefined || launchedEffort === intent.askerEffort;
  const isModelPicked = asked !== undefined && !isSameModel(model, asked);
  if (
    intent.canApply &&
    intent.effort !== undefined &&
    model !== undefined &&
    isEffortDesktops &&
    !isModelPicked
  ) {
    const effort = effortFor(next, model, intent.effort);
    if (effort !== launchedEffort) {
      next = withEffort(next, effort);
      setEffort = effort;
    }
  }
  let runsOn: string | undefined;
  if (model !== undefined) {
    runsOn = pickerFormOf(model);
  }
  let insteadOf: string | undefined;
  if (setModel !== undefined && launched !== undefined) {
    insteadOf = pickerFormOf(launched);
  }
  const { canApply, model: askedModel, effort: askedEffort } = intent;
  const claim = { runsOn, runsAt: effortOfArgs(next), setModel, setEffort, insteadOf, canApply };
  return { args: next, claim: { ...claim, askedModel, askedEffort } };
}

export { intentFor, isFirstLaunch, isSameTitle, launchWith, notesSessionsOf };
