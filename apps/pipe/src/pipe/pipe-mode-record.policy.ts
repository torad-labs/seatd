import { BYPASS_MODE } from "./pipe-start-model.policy.ts";

/*
 * The permission mode a replacement program is started in, kept as what was asked and what became of it. Desktop
 * asking for a mode is not the program taking it: the program answers each `set_permission_mode`, and may refuse.
 * A replacement seeded with a mode the program refused would run with authority nobody was given, so a request
 * changes nothing until it is answered, and then counts by its outcome:
 *
 * - accepted: the mode asked is the session's mode;
 * - refused, or never answered by the time the program is replaced (the replacement is asked again, and its answer
 *   counts as any program's): the session stays in the mode it is in, unless the request could only restrict it,
 *   and then the replacement is still started in the mode asked. A restriction somebody asked for is not dropped
 *   because one program could not apply it.
 *
 * Only two things are known to restrict, and no order of modes is invented beyond them: moving to plan, and moving
 * off a bypass the session is settled in. The mode a program says it is in (`status`) is its own word. Everything
 * here is read in the order it came, and a later word stands over an earlier one: a mode the program moves to after a
 * request stands over that request unless the program then accepts it, and an acceptance stands over a mode said
 * before it and over every request asked before the accepted one. A request no answer can be matched to (no id, or
 * an id another open request holds) counts as refused.
 *
 * What is kept here is a seed for the next program's argv. It is not a reading of the mode any program runs in.
 */

const PLAN_MODE = "plan";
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
  /**
   * Which of the seat's programs this is the record of, counted from the first. An answer a program before it left
   * behind is no word of this one, whatever request id it names.
   */
  readonly program: number;
}

function newModeRecord(launched: string | undefined): ModeRecord {
  return { launched, carried: undefined, settled: undefined, open: [], program: 0 };
}

/**
 * Whether a refused request still seeds the next program: it could only have restricted the session, and the program
 * has said no mode of its own since it was asked.
 */
function isKeptRestriction(record: ModeRecord, request: ModeRequest): boolean {
  if (request.isOvertaken === true) {
    return false;
  }
  if (request.mode === PLAN_MODE) {
    return true;
  }
  return request.mode !== BYPASS_MODE && (record.settled ?? record.launched) === BYPASS_MODE;
}

function overtaken(request: ModeRequest): ModeRequest {
  return { ...request, isOvertaken: true };
}

/**
 * The program answered request `id`. An answer to a request not kept changes nothing. An acceptance is the program's
 * word as much as a mode it says: what was asked before the accepted request and is still open is overtaken by it.
 */
function modeAnswered(record: ModeRecord, id: string, isAccepted: boolean): ModeRecord {
  const at = record.open.findIndex((candidate) => candidate.id === id);
  const request = record.open[at];
  if (request === undefined) {
    return record;
  }
  if (isAccepted) {
    const open = [...record.open.slice(0, at).map(overtaken), ...record.open.slice(at + 1)];
    return { ...record, settled: request.mode, open };
  }
  const open = record.open.filter((candidate) => candidate.id !== id);
  if (isKeptRestriction(record, request)) {
    return { ...record, settled: request.mode, open };
  }
  return { ...record, open };
}

/**
 * Desktop asked for `mode` in a way no answer can be told to be its own: without an id, or under an id another
 * request still open holds. Nothing can show the program took it, so it counts as refused at once.
 */
function modeUnanswerable(record: ModeRecord, mode: string): ModeRecord {
  if (isKeptRestriction(record, { id: "", mode })) {
    return { ...record, settled: mode };
  }
  return record;
}

/**
 * Desktop asked the running program for `mode` under request `id`. A request still open under that id can no longer
 * be told from this one by its answer, so it is settled as refused first.
 */
function modeRequested(record: ModeRecord, id: string, mode: string): ModeRecord {
  const earlier = modeAnswered(record, id, false);
  let asked: ModeRecord = { ...earlier, open: [...earlier.open, { id, mode }] };
  while (asked.open.length > OPEN_REQUESTS_KEPT) {
    const [oldest] = asked.open;
    asked = modeAnswered(asked, oldest?.id ?? id, false);
  }
  return asked;
}

/**
 * The running program said it is in `mode` now. A mode it moved to is a later word than anything asked before it and
 * not yet answered: such a request changes the mode again only if the program goes on to accept it.
 */
function modeSaid(record: ModeRecord, mode: string): ModeRecord {
  if (mode === (record.settled ?? record.launched)) {
    // The mode it was in already is no new word: the record stands as it is, the launch's own argv included.
    return record;
  }
  return { ...record, settled: mode, open: record.open.map(overtaken) };
}

/**
 * The record a replacement program starts from. The program being replaced answers nothing more, and what it left
 * unanswered is nobody's yes yet, so each request is settled as refused here, oldest first, and noted again once the
 * replacement is asked it. The mode left is the one the
 * replacement is started in; none means its argv is the first launch's, mode and all.
 */
function modeCarried(record: ModeRecord): ModeRecord {
  let settled = record;
  for (const request of record.open) {
    settled = modeAnswered(settled, request.id, false);
  }
  const mode = settled.settled;
  return {
    launched: mode ?? record.launched,
    carried: mode,
    settled: mode,
    open: [],
    program: record.program + 1,
  };
}

/**
 * Whether the session is settled in bypass: launched in it, moved into it with the program's acceptance, or said to
 * be in it by the program, and not asked off it since. A bypass only asked for does not count.
 */
function isBypassSettled(record: ModeRecord): boolean {
  return modeCarried(record).launched === BYPASS_MODE;
}

export type { ModeRecord };
export {
  isBypassSettled,
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  modeUnanswerable,
  newModeRecord,
};
