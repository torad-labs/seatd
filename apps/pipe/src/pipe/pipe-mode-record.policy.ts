/*
 * The permission mode a replacement program is started in, kept as what was asked and what became of it. Desktop
 * asking for a mode is not the program taking it: the program answers each `set_permission_mode`, and may refuse.
 * A replacement seeded with a mode the program refused would run with authority nobody was given, so a request
 * changes nothing until it is answered, and then counts by its outcome:
 *
 * - accepted: the mode asked is the session's mode;
 * - refused, or never answered by the time the program is replaced (Desktop is told that request failed): the
 *   session stays in the mode it is in, unless the request could only restrict it, and then the replacement is
 *   still started in the mode asked. A restriction somebody asked for is not dropped because one program could not
 *   apply it.
 *
 * Only two things are known to restrict, and no order of modes is invented beyond them: moving to plan, and moving
 * off a bypass the session is settled in. The mode a program says it is in (`status`) is its own word. Everything
 * here is read in the order it came, and a later word stands over an earlier one: a mode the program says after a
 * request stands over that request unless the program then accepts it, and an acceptance stands over a mode said
 * before it.
 *
 * What is kept here is a seed for the next program's argv. It is not a reading of the mode any program runs in.
 */

const PLAN_MODE = "plan";
const BYPASS_MODE = "bypassPermissions";
/** Requests kept while unanswered. To make room the oldest is settled as refused: it is never left to count. */
const OPEN_REQUESTS_KEPT = 32;

interface ModeRequest {
  readonly id: string;
  readonly mode: string;
  /** Whether the program said a mode of its own after this was asked: only its acceptance stands over that word. */
  readonly isOvertaken?: true;
}

interface ModeRecord {
  /** The mode the running program was started in, when its argv named one. */
  readonly launched: string | undefined;
  /** The mode the last replacement was started in; none is the first launch's own argv, mode and all. */
  readonly carried: string | undefined;
  /** The mode the session is settled in since the running program started; none is the mode it was launched in. */
  readonly settled: string | undefined;
  /** What Desktop asked and the program has not answered, oldest first. */
  readonly open: readonly ModeRequest[];
}

function newModeRecord(launched: string | undefined): ModeRecord {
  return { launched, carried: undefined, settled: undefined, open: [] };
}

/**
 * Whether a refused request still seeds the next program: it could only have restricted the session, and the program
 * has said no mode of its own since it was asked.
 */
function isKeptRestriction(record: ModeRecord, request: ModeRequest): boolean {
  if (request.isOvertaken === true) {
    return false;
  }
  return request.mode === PLAN_MODE || (record.settled ?? record.launched) === BYPASS_MODE;
}

/** The program answered request `id`. An answer to a request not kept changes nothing. */
function modeAnswered(record: ModeRecord, id: string, isAccepted: boolean): ModeRecord {
  const request = record.open.find((candidate) => candidate.id === id);
  if (request === undefined) {
    return record;
  }
  const open = record.open.filter((candidate) => candidate.id !== id);
  if (isAccepted || isKeptRestriction(record, request)) {
    return { ...record, settled: request.mode, open };
  }
  return { ...record, open };
}

/** Desktop asked the running program for `mode` under request `id`. Asked again under the same id, it is one request. */
function modeRequested(record: ModeRecord, id: string, mode: string): ModeRecord {
  const others = record.open.filter((request) => request.id !== id);
  let asked: ModeRecord = { ...record, open: [...others, { id, mode }] };
  while (asked.open.length > OPEN_REQUESTS_KEPT) {
    const [oldest] = asked.open;
    asked = modeAnswered(asked, oldest?.id ?? id, false);
  }
  return asked;
}

/**
 * The running program said it is in `mode` now. That is a later word than anything asked before it and not yet
 * answered: such a request changes the mode again only if the program goes on to accept it.
 */
function modeSaid(record: ModeRecord, mode: string): ModeRecord {
  const open = record.open.map((request): ModeRequest => ({ ...request, isOvertaken: true }));
  return { ...record, settled: mode, open };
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
  const mode = settled.settled;
  return { launched: mode ?? record.launched, carried: mode, settled: mode, open: [] };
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
