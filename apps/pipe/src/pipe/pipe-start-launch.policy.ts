import { isHostSession } from "@seatd/protocol/host-session";
import { modelOfArgs, withModel } from "./pipe-model-switch.policy.ts";
import type { KeptIntent, StartClaim, StartIntent } from "./pipe-start-intent.policy.ts";
import {
  effortFor,
  effortOfArgs,
  isEffort,
  isExactModel,
  isSameModel,
  listedIdOf,
  pickerFormOf,
  pickerModelsOf,
  windowTagOf,
  withEffort,
} from "./pipe-start-model.policy.ts";

/*
 * What the launcher of a session Claude Desktop has just started reads off its own launch, and how it starts its
 * program by what was left for it (32-pipe-seats.md section 2.1, `pipe-start-intent.policy.ts`). A launch names its
 * family by the notes folder Desktop hands it, the folder of the session that started it or of the first session
 * of its line, and its title by the name Desktop gives its process. Nothing a record holds reaches the launch
 * unchecked: a model must be one the launch's own picker lists, an effort one of Desktop's levels.
 */

const NOTES_FOLDER = "/side-session-notes/";
const ADD_DIR_FLAG = "--add-dir";
/** The flags that continue a session that has had its first turn. */
const RESUME_FLAGS = ["--resume", "-r", "--continue", "-c"] as const;
/** How many characters, as a person counts them, Desktop keeps of a title when it names a session's process. */
const NAME_LENGTH = 64;
const SPACING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const UNSEEN = /(?![‌‍])[\p{Cf}\p{Cs}]/gu;
const SPACES = /\s+/gu;
/** The two ids Desktop spells out, in any case, where it shows a title; both sides of a match are read alike. */
const SESSION_ID = /session_id/giu;
const TASK_ID = /task_id/giu;
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A launch as it identifies itself: its session, the name Desktop gave its process, and its notes folders. */
interface Launch {
  readonly child: string;
  readonly title: string;
  readonly notes: readonly string[];
}

/**
 * The name Desktop gives the process of a session titled `title`: the title cleaned as Desktop cleans it before
 * it shows it and again before it names the process, cut to the length Desktop cuts it to.
 */
function processNameOf(title: string): string {
  const clean = title
    .replaceAll("`", "'")
    .replaceAll(SESSION_ID, "session id")
    .replaceAll(TASK_ID, "task id")
    .replaceAll("⏎", " ")
    .replaceAll(SPACING, " ")
    .replaceAll(UNSEEN, "")
    .replaceAll(SPACES, " ")
    .trim();
  return Array.from(characters.segment(clean), (part) => part.segment)
    .slice(0, NAME_LENGTH)
    .join("")
    .trim();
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
  return !args.some((arg) => RESUME_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

/** Whether `intent` was left by another session of the family `launch`'s notes folder names. */
function isOfFamily(intent: StartIntent, launch: Launch): boolean {
  return intent.asker !== launch.child && launch.notes.some((session) => intent.family.includes(session));
}

/**
 * Whether a session of `launch`'s family has a `start_session` call Desktop has not answered yet that this launch
 * could be the answer to: one that gave the title Desktop named this launch's process by, or gave none. A call
 * for a session of another name is never this launch's, so a card's session, and any other, never waits for it.
 */
function hasUnansweredCall(kept: readonly KeptIntent[], launch: Launch): boolean {
  const name = processNameOf(launch.title);
  return kept.some(
    ({ kind, intent }) =>
      kind === "notice" &&
      isOfFamily(intent, launch) &&
      (name === "" || intent.title === undefined || processNameOf(intent.title) === name),
  );
}

/**
 * The waiting card of `launch`'s family that this launch is the session of, and how many such cards it could not
 * choose between. A click names no card, so a card is this session's only when no other waiting card would have
 * its session named as this one is, or when every such card asks for the same thing: then the oldest is taken.
 */
function cardFor(
  kept: readonly KeptIntent[],
  launch: Launch,
): { readonly card: KeptIntent | undefined; readonly rivals: number } {
  const name = processNameOf(launch.title);
  const named = kept
    .filter(
      ({ kind, intent }) =>
        kind === "card" &&
        name !== "" &&
        isOfFamily(intent, launch) &&
        intent.title !== undefined &&
        processNameOf(intent.title) === name,
    )
    .sort((left, right) => left.intent.madeAtMs - right.intent.madeAtMs);
  const [first] = named;
  const isOneAsk = named.every(
    ({ intent }) => intent.model === first?.intent.model && intent.effort === first?.intent.effort,
  );
  if (isOneAsk) {
    return { card: first, rivals: 0 };
  }
  return { card: undefined, rivals: named.length };
}

/**
 * The model a record asks a launch for, when the launch's own picker lists it: the listed id it names, as Desktop
 * itself would start it, with the context-window tag it was asked with.
 */
function listedModelOf(model: string | undefined, args: readonly string[]): string | undefined {
  const models = pickerModelsOf(args);
  if (model === undefined || models.length === 0) {
    return undefined;
  }
  const listed = listedIdOf(model, models);
  if (listed === undefined) {
    return undefined;
  }
  return `${listed}${windowTagOf(model).toLowerCase()}`;
}

/**
 * The model to put on a launch Desktop gave `launched`, for an intent that asks `asked`; nothing when the launch
 * stays as it is. Where Desktop gave the model asked, only a window asked for by its tag is still to be put, and a
 * model asked without a tag keeps the window Desktop gave it. A card's session may be on a model a person picked on
 * the card, so there only Desktop's own fallback, the caller's model, is replaced, and no window is changed.
 */
function modelToPut(
  intent: StartIntent,
  launched: string | undefined,
  asked: string | undefined,
): string | undefined {
  if (asked === undefined || launched === asked) {
    return undefined;
  }
  if (isSameModel(launched, asked)) {
    if (!intent.isFromCard && windowTagOf(asked) !== "") {
      return asked;
    }
    if (launched !== undefined && !isExactModel(launched, asked)) {
      return `${pickerFormOf(asked)}${windowTagOf(launched).toLowerCase()}`;
    }
    return undefined;
  }
  if (intent.isFromCard && !isSameModel(launched, intent.askerModel)) {
    return undefined;
  }
  return asked;
}

/**
 * The effort to put on a launch that now names `model`; nothing when it stays. An effort is put only on the model
 * that was asked, or on the caller's own when none was, lowered to the most Desktop allows that model. A card's
 * session keeps an effort a person picked: only the caller's own, Desktop's fallback, is replaced.
 */
function effortToPut(
  intent: StartIntent,
  next: readonly string[],
  launch: { readonly launched: string | undefined; readonly asked: string | undefined },
): string | undefined {
  const model = modelOfArgs(next);
  const launchedEffort = effortOfArgs(next);
  if (!isEffort(intent.effort) || model === undefined) {
    return undefined;
  }
  const isOnAsked = launch.asked !== undefined && isSameModel(model, launch.asked);
  const isOnCallers =
    intent.model === undefined && (!intent.isFromCard || isSameModel(model, intent.askerModel));
  const isPicked = intent.isFromCard && launchedEffort !== undefined && launchedEffort !== intent.askerEffort;
  if (!(isOnAsked || isOnCallers) || isPicked) {
    return undefined;
  }
  const effort = effortFor(next, model, intent.effort);
  if (effort === launchedEffort) {
    return undefined;
  }
  return effort;
}

/** A launch's arguments with an intent's model and effort put on them, and what the launcher says it did. */
function launchWith(
  intent: StartIntent,
  args: readonly string[],
): {
  readonly args: readonly string[];
  readonly claim: Omit<StartClaim, "asker" | "child" | "expiresAtMs">;
} {
  const launched = modelOfArgs(args);
  const asked = listedModelOf(intent.model, args);
  let next = args;
  let setModel: string | undefined;
  let setEffort: string | undefined;
  let insteadOf: string | undefined;
  if (intent.canApply) {
    setModel = modelToPut(intent, launched, asked);
  }
  if (setModel !== undefined) {
    next = withModel(next, setModel);
    insteadOf = pickerFormOf(launched ?? "");
  }
  if (intent.canApply) {
    setEffort = effortToPut(intent, next, { launched, asked });
  }
  if (setEffort !== undefined) {
    next = withEffort(next, setEffort);
  }
  const model = modelOfArgs(next);
  let runsOn: string | undefined;
  let runsWindow: string | undefined;
  if (model !== undefined) {
    runsOn = pickerFormOf(model);
    const tag = windowTagOf(model).toLowerCase();
    if (tag !== "") {
      runsWindow = tag;
    }
  }
  const { canApply, model: askedModel, effort: askedEffort } = intent;
  const baseClaim = {
    runsOn,
    runsAt: effortOfArgs(next),
    setModel,
    setEffort,
    insteadOf,
    canApply,
    askedModel,
    askedEffort,
  };
  if (runsWindow !== undefined) {
    return { args: next, claim: { ...baseClaim, runsWindow } };
  }
  return { args: next, claim: baseClaim };
}

export type { Launch };
export { cardFor, hasUnansweredCall, isFirstLaunch, launchWith, notesSessionsOf, processNameOf };
