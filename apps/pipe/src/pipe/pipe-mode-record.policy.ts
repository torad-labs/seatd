/*
 * The permission mode a replacement program is started in, kept as what was asked and what became of it. Desktop
 * asking for a mode is not the program taking it: the program answers each `set_permission_mode`, and may refuse.
 * A replacement seeded with a mode the program refused would run with authority nobody was given, so a request
 * counts by its outcome:
 *
 * - accepted: the mode asked is the session's mode;
 * - refused, or never answered by the time the program is replaced (Desktop is told that request failed): the
 *   session stays in the mode it was in, unless the request could only restrict it, and then the replacement is
 *   still started in the mode asked. A restriction somebody asked for is not dropped because one program could not
 *   apply it.
 *
 * Only two things are known to restrict, and no order of modes is invented beyond them: moving to plan, and moving
 * off bypass. The mode a program says it is in (`status`) is its own word and stands over anything asked before it.
 *
 * What is kept here is a seed for the next program's argv. It is not a reading of the mode any program runs in.
 */

const PLAN_MODE = "plan";
const BYPASS_MODE = "bypassPermissions";
/** Requests kept while unanswered. One dropped for room counts as it did before outcomes were read: by its asking. */
const OPEN_REQUESTS_KEPT = 32;

/** A mode and whose word it is: an unanswered request's (`by`), or settled (no `by`). No mode is the launch's own. */
interface ModeSeed {
  readonly mode: string | undefined;
  readonly by?: string;
}

interface ModeRequest {
  readonly id: string;
  readonly mode: string;
  /** What the seed was when this was asked: what a refusal goes back to. */
  readonly replaced: ModeSeed;
}

interface ModeRecord {
  /** The mode the running program was started in, when its argv named one. */
  readonly launched: string | undefined;
  /** The mode the last replacement was started in; none is the first launch's own argv, mode and all. */
  readonly carried: string | undefined;
  readonly seed: ModeSeed;
  readonly open: readonly ModeRequest[];
}

function newModeRecord(launched: string | undefined): ModeRecord {
  return { launched, carried: undefined, seed: { mode: undefined }, open: [] };
}

/** Desktop asked the running program for `mode` under request `id`. */
function modeRequested(record: ModeRecord, id: string, mode: string): ModeRecord {
  const others = record.open.filter((request) => request.id !== id);
  let replaced = record.seed;
  if (replaced.by === id) {
    // The same request asked again is one request: a refusal goes back to the mode before it was first asked.
    replaced = record.open.find((request) => request.id === id)?.replaced ?? { mode: undefined };
  }
  const open = [...others, { id, mode, replaced }].slice(-OPEN_REQUESTS_KEPT);
  return { ...record, seed: { mode, by: id }, open };
}

/** The running program said it is in `mode` now. */
function modeSaid(record: ModeRecord, mode: string): ModeRecord {
  return { ...record, seed: { mode } };
}

/**
 * Whether a refused request still seeds the next program: it could only have restricted the session. A bypass that
 * is itself only asked for is no bypass to move off.
 */
function isRestriction(record: ModeRecord, request: ModeRequest): boolean {
  if (request.mode === PLAN_MODE) {
    return true;
  }
  const { replaced } = request;
  return replaced.by === undefined && (replaced.mode ?? record.launched) === BYPASS_MODE;
}

/** `seed` once request `id` is settled: `settled` in its place when the seed was that request's word. */
function seedAfter(seed: ModeSeed, id: string, settled: ModeSeed): ModeSeed {
  if (seed.by === id) {
    return settled;
  }
  return seed;
}

/** The program answered request `id`. An answer to a request not kept changes nothing. */
function modeAnswered(record: ModeRecord, id: string, isAccepted: boolean): ModeRecord {
  const request = record.open.find((candidate) => candidate.id === id);
  if (request === undefined) {
    return record;
  }
  let settled: ModeSeed = request.replaced;
  if (isAccepted || isRestriction(record, request)) {
    settled = { mode: request.mode };
  }
  const open = record.open
    .filter((candidate) => candidate.id !== id)
    .map((later) => ({ ...later, replaced: seedAfter(later.replaced, id, settled) }));
  return { ...record, seed: seedAfter(record.seed, id, settled), open };
}

/**
 * The record a replacement program starts from. The program being replaced answers nothing more, and Desktop is told
 * each request it left unanswered failed, so each is settled as refused, oldest first. The mode left is the one the
 * replacement is started in; none means its argv is the first launch's, mode and all.
 */
function modeCarried(record: ModeRecord): ModeRecord {
  let settled = record;
  for (const request of record.open) {
    settled = modeAnswered(settled, request.id, false);
  }
  const { mode } = settled.seed;
  return { launched: mode ?? record.launched, carried: mode, seed: { mode }, open: [] };
}

/**
 * Whether the session is settled in bypass: launched in it, moved into it with the program's acceptance, or said to
 * be in it by the program, and not asked off it since. A bypass only asked for does not count.
 */
function isBypassSettled(record: ModeRecord): boolean {
  return modeCarried(record).launched === BYPASS_MODE;
}

export type { ModeRecord };
export { isBypassSettled, modeAnswered, modeCarried, modeRequested, modeSaid, newModeRecord };
