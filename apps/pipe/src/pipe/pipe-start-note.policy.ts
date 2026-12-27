import type { StartClaim } from "./pipe-start-intent.policy.ts";
import { isExactModel, isSameModel, pickerFormOf, windowTagOf } from "./pipe-start-model.policy.ts";

/*
 * What a session's program is told, with Claude Desktop's answer to its `start_session` call, about the model and
 * effort it asked for (docs/architecture.md section 2.1): what the new session started on, or plainly why it is not on
 * what was asked. One sentence in square brackets after Desktop's own words, so a program reads it as the
 * launcher's and not as Desktop's.
 */

interface Asked {
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

/** What a call asked for, as a note names it: `"model" at high effort`, either part alone, or neither. */
function askedWordsOf(asked: Asked): string {
  const parts: string[] = [];
  if (asked.model !== undefined) {
    parts.push(`"${asked.model}"`);
  }
  if (asked.effort !== undefined) {
    parts.push(`${asked.effort} effort`);
  }
  return parts.join(" at ");
}

/**
 * The note for a session that started before it could be told what was asked, naming what it started on, and what
 * becomes of what was asked: its launcher has Desktop set it after the first turn (`pipe-start-late.service.ts`),
 * except a context window, which Desktop picks for a model itself.
 */
function leftNoteOf(asked: Asked, ranOn: Asked | undefined, canApply: boolean): string {
  const words = askedWordsOf(asked);
  const chosen = askedWordsOf(ranOn ?? { model: undefined, effort: undefined });
  let named = "";
  if (chosen !== "") {
    named = ` (${chosen})`;
  }
  const left = `the new session started on what Desktop chose${named}, not ${words}: it had started before this session's launcher could tell its launcher what was asked`;
  if (!canApply) {
    return `[seatd-pipe: ${left}. This session is not in bypass permissions mode, where the app asks the user before one session changes another's model or effort: once its first turn is over, set_session_model or set_session_effort has the app ask.]`;
  }
  let { effort } = asked;
  let model: string | undefined;
  if (asked.model !== undefined && !isSameModel(asked.model, ranOn?.model)) {
    model = pickerFormOf(asked.model);
  }
  if (effort === ranOn?.effort) {
    effort = undefined;
  }
  const moves = askedWordsOf({ model, effort });
  if (moves === "") {
    return `[seatd-pipe: ${left}. It keeps the context window Desktop launched it with.]`;
  }
  return `[seatd-pipe: ${left}. It moves to ${moves} by itself once its first turn is over, unless the user picks another first; get_session shows what it runs on.]`;
}

/**
 * The note for a call that wrote to a session already started from a card: what the user picked there, or left as
 * the card showed it, stays.
 */
function keptNoteOf(asked: Asked, ranOn: Asked | undefined): string {
  const chosen = askedWordsOf(ranOn ?? { model: undefined, effort: undefined });
  let named = "";
  if (chosen !== "") {
    named = ` (${chosen})`;
  }
  return `[seatd-pipe: the session had already started from its card and keeps what it started on${named}, not ${askedWordsOf(asked)}. set_session_model and set_session_effort change it.]`;
}

/** Whether `claim` runs on `askedModel` (same case and requested context window), and the display model name. */
function modelMatchOf(
  askedModel: string | undefined,
  claim: StartClaim,
): { readonly isOnModel: boolean; readonly ranModel: string | undefined } {
  if (askedModel === undefined) {
    return { isOnModel: true, ranModel: claim.runsOn };
  }
  const askedWindow = windowTagOf(askedModel).toLowerCase();
  const actualWindow = (claim.runsWindow ?? windowTagOf(claim.runsOn ?? "")).toLowerCase();
  const isOnModel =
    isExactModel(claim.runsOn, askedModel) && (askedWindow === "" || actualWindow === askedWindow);
  let ranModel = claim.runsOn;
  if (ranModel !== undefined && askedWindow !== "" && actualWindow !== "" && windowTagOf(ranModel) === "") {
    ranModel = `${ranModel}${actualWindow}`;
  }
  return { isOnModel, ranModel };
}

function offModelNoteOf(
  askedModel: string | undefined,
  ranModel: string | undefined,
  claim: StartClaim,
  isFromCard: boolean,
): string {
  const shown = ranModel ?? "Desktop's default";
  if (isFromCard && isExactModel(claim.runsOn, askedModel)) {
    return `[seatd-pipe: the new session runs on "${shown}", not "${askedModel ?? ""}": a card's session keeps the context window Desktop launched it with.]`;
  }
  return `[seatd-pipe: the new session runs on "${shown}", not "${askedModel ?? ""}": its launcher could not put that model on its launch, and left it as Desktop launched it.]`;
}

/**
 * The note for a start that named a session. `claim` is what the new session's launcher left, none when it has not
 * said yet; `unrecorded` is why Desktop's record of the session could not be brought to the model, when it could not.
 */
function startNoteOf(
  asked: Asked,
  outcome: {
    readonly claim: StartClaim | undefined;
    readonly unrecorded?: string | undefined;
    /** Whether the session's first launch is over, though it left no claim: it started without what was asked. */
    readonly hasStarted?: boolean;
    /** What that launch says it started on, when it said. */
    readonly ranOn?: Asked;
    /** Whether the start came from a proposal card, which keeps the window Desktop launched it with. */
    readonly isFromCard?: boolean;
    /** Whether the new session's launcher may put in place what was asked without the app asking the user. */
    readonly canApply?: boolean;
    /** Whether the session ran before the call, and so keeps what it runs on. */
    readonly isBriefOnly?: boolean;
  },
): string {
  const { claim, unrecorded } = outcome;
  const words = askedWordsOf(asked);
  if (claim === undefined && outcome.isBriefOnly === true) {
    return keptNoteOf(asked, outcome.ranOn);
  }
  if (claim === undefined && outcome.hasStarted === true) {
    return leftNoteOf(asked, outcome.ranOn, outcome.canApply === true);
  }
  if (claim === undefined) {
    return `[seatd-pipe: the new session's launcher has not said what it started on yet, so it is not confirmed on ${words}. It takes that when it starts on this machine; get_session shows what it runs on.]`;
  }
  const { isOnModel, ranModel } = modelMatchOf(asked.model, claim);
  const isAtEffort = asked.effort === undefined || claim.runsAt === asked.effort;
  const ranOn = askedWordsOf({ model: ranModel, effort: claim.runsAt });
  if (!(claim.canApply || (isOnModel && isAtEffort))) {
    return `[seatd-pipe: the new session was left on what Desktop chose (${ranOn}), not ${words}: this session is not in bypass permissions mode, where the app asks the user before one session changes another's model or effort. Changing its model now would stop its first turn.]`;
  }
  if (!isOnModel) {
    return offModelNoteOf(asked.model, ranModel, claim, outcome.isFromCard === true);
  }
  let recorded = "";
  if (unrecorded !== undefined) {
    recorded = ` Desktop's own record of it was not updated (${unrecorded}), so get_session may name another, and the app may start it on that one after a restart.`;
  }
  if (!isAtEffort) {
    const model = askedWordsOf({ model: claim.runsOn, effort: undefined });
    return `[seatd-pipe: the new session started on ${model} before its first turn, at ${claim.runsAt ?? "Desktop's default"} effort, not ${asked.effort ?? ""}: that is the most Desktop allows the model.${recorded}]`;
  }
  return `[seatd-pipe: the new session started on ${words} before its first turn, as asked.${recorded}]`;
}

/**
 * The note for a start whose ask could not be left for the new session at all, because the launcher's records
 * could not be used: the session starts as Desktop launched it, and Desktop's rule decides on what.
 */
function unkeptNoteOf(asked: Asked): string {
  return `[seatd-pipe: ${askedWordsOf(asked)} could not be left for the new session, because this launcher's start records could not be used, so it starts as Desktop launched it: on that only if Desktop kept it, else on this session's own model. get_session shows what it runs on, and set_session_model changes it.]`;
}

/**
 * The note for a proposal that showed a card. Desktop's card shows the model asked only where Desktop's own rule
 * kept it. `isKept` is whether the launcher kept what was asked for the card's session to start on, and `rivals`
 * how many other waiting cards of the family have this title and ask for something else.
 */
function cardNoteOf(
  asked: Asked,
  kept: { readonly canApply: boolean; readonly isKept: boolean; readonly rivals: number },
): string {
  const words = askedWordsOf(asked);
  if (!kept.canApply) {
    return `[seatd-pipe: the card's session starts on what the card shows, which may not be ${words}: this session is not in bypass permissions mode, where the app asks the user before one session changes another's model or effort. The user can pick the model on the card.]`;
  }
  if (!kept.isKept) {
    return `[seatd-pipe: ${words} could not be kept for the card's session, which starts on what the card shows. The user can pick the model on the card.]`;
  }
  if (kept.rivals > 0) {
    return `[seatd-pipe: another waiting card has this title and asks for something else, and a card's start does not say which card it is, so neither session will be put on what was asked: each starts on what its card shows. Withdraw this card and propose it again under a title of its own to have it start on ${words}.]`;
  }
  return `[seatd-pipe: the card may not show ${words}, but its session starts on that when the card is started, before its first turn. It starts on what the card shows instead when the user picks another model there.]`;
}

export type { Asked };
export { cardNoteOf, startNoteOf, unkeptNoteOf };
