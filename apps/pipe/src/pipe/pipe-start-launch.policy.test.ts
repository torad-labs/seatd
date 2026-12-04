import { expect, test } from "bun:test";
import {
  ASKER,
  CHILD,
  desktopArgs,
  FABLE,
  NEON,
  NOTES_ROOT,
  NOW_MS,
  OPUS,
  TITLE,
} from "./_pipe-start-scene.ts";
import type { KeptIntent, StartIntent } from "./pipe-start-intent.policy.ts";
import {
  cardFor,
  hasUnansweredCall,
  isFirstLaunch,
  type Launch,
  notesSessionsOf,
  processNameOf,
} from "./pipe-start-launch.policy.ts";

/*
 * How the launcher of a session Desktop has just started tells which record is its own (32-pipe-seats.md section
 * 2.1): the name Desktop gives its process, the family its notes folder names, whether a call of the family is
 * unanswered, and the one waiting card it can only be the session of.
 */

const OTHER_SESSION = "local_0a0a0a0a-1111-4222-8333-444444444444";
const THIRD_SESSION = "local_9b9b9b9b-5555-4666-8777-888888888888";
const SOON_MS = 1000;
const LATER_MS = 5000;
const NAME_LENGTH = 64;
const FAMILY_MEMBERS = 3;
const TWO_CARDS = 2;
const FAMILY = "👨‍👩‍👧";
const LAUNCH: Launch = { child: CHILD, title: TITLE, notes: [ASKER] };

function intentWith(more: Partial<StartIntent> = {}): StartIntent {
  return {
    asker: ASKER,
    family: [ASKER],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: undefined,
    isFromCard: true,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
    ...more,
  };
}

function keptWith(kind: KeptIntent["kind"], more: Partial<StartIntent> = {}): KeptIntent {
  const intent = intentWith(more);
  return { name: `${kind}.${intent.model}.${intent.effort}.${intent.madeAtMs}`, kind, intent };
}

test("a title is named as Desktop names a process: quotes, session_id, line marks and spacing cleaned", () => {
  expect(processNameOf("Audit  the\n pipe")).toBe("Audit the pipe");
  expect(processNameOf("  Audit the pipe  ")).toBe("Audit the pipe");
  expect(processNameOf("Fix `x` now")).toBe("Fix 'x' now");
  expect(processNameOf("Audit ⏎ the pipe")).toBe("Audit the pipe");
  expect(processNameOf("Audit\tthe\u0007pipe")).toBe("Audit the pipe");
  expect(processNameOf("Read session_id notes")).toBe("Read session id notes");
});

test("a title's invisible format characters are dropped, but a joiner that makes one emoji is kept", () => {
  expect(processNameOf("Audit\u200bthe pipe")).toBe("Auditthe pipe");
  expect(processNameOf(`Family ${FAMILY}`)).toBe(`Family ${FAMILY}`);
});

test("a title with nothing in it is named nothing", () => {
  expect(processNameOf("")).toBe("");
  expect(processNameOf(" \n ")).toBe("");
});

test("a title is cut at the length Desktop cuts it to and no shorter title is touched", () => {
  const long = "a".repeat(NAME_LENGTH + FAMILY_MEMBERS);

  expect(processNameOf(long)).toBe("a".repeat(NAME_LENGTH));
  expect(processNameOf("a".repeat(NAME_LENGTH))).toBe("a".repeat(NAME_LENGTH));
  expect(processNameOf(`${long} more`)).toBe(processNameOf(long));
});

test("a title is cut by characters as a person counts them, so no emoji is split in two", () => {
  const title = `${"a".repeat(NAME_LENGTH - 1)}${FAMILY}${FAMILY}`;

  expect(processNameOf(title)).toBe(`${"a".repeat(NAME_LENGTH - 1)}${FAMILY}`);
});

test("a cut that ends in a space leaves no trailing space in the name", () => {
  const title = `${"a".repeat(NAME_LENGTH - 1)} after`;

  expect(processNameOf(title)).toBe("a".repeat(NAME_LENGTH - 1));
});

test("the sessions whose notes folder a launch was given are read in either spelling of the flag", () => {
  expect(notesSessionsOf(["--add-dir", `${NOTES_ROOT}/${ASKER}`])).toEqual([ASKER]);
  expect(
    notesSessionsOf([`--add-dir=${NOTES_ROOT}/${ASKER}`, `--add-dir=${NOTES_ROOT}/${OTHER_SESSION}/`]),
  ).toEqual([ASKER, OTHER_SESSION]);
  expect(notesSessionsOf(desktopArgs({ model: FABLE, notes: [ASKER, OTHER_SESSION] }))).toEqual([
    ASKER,
    OTHER_SESSION,
  ]);
});

test("a folder that is no session's notes folder names no session", () => {
  expect(notesSessionsOf([])).toEqual([]);
  expect(notesSessionsOf(["--add-dir", "/home/user/project"])).toEqual([]);
  expect(notesSessionsOf([`--add-dir=${NOTES_ROOT}/not-a-session`])).toEqual([]);
  expect(notesSessionsOf([`--other=${NOTES_ROOT}/${ASKER}`, "--add-dir"])).toEqual([]);
});

test("a launch is a first launch unless it resumes a session, in any spelling of the flag", () => {
  expect(isFirstLaunch(desktopArgs({ model: FABLE }))).toBe(true);
  expect(isFirstLaunch(["--resume", CHILD])).toBe(false);
  expect(isFirstLaunch([`--resume=${CHILD}`])).toBe(false);
  expect(isFirstLaunch(["-r", CHILD])).toBe(false);
  expect(isFirstLaunch(["--continue"])).toBe(false);
  expect(isFirstLaunch(["-c"])).toBe(false);
});

test("a flag that only begins like a resume flag does not make a launch a resume", () => {
  expect(isFirstLaunch(["--resumed"])).toBe(true);
  expect(isFirstLaunch(["--continued", "-cat"])).toBe(true);
});

test("a call of the launch's family that Desktop has not answered is an unanswered call", () => {
  expect(hasUnansweredCall([keptWith("notice")], LAUNCH)).toBe(true);
  expect(hasUnansweredCall([keptWith("notice", { family: [OTHER_SESSION, ASKER] })], LAUNCH)).toBe(true);
});

test("a call that gave another title is not one this launch could be the answer to", () => {
  expect(hasUnansweredCall([keptWith("notice", { title: "Another task" })], LAUNCH)).toBe(false);
  expect(hasUnansweredCall([keptWith("notice", { title: ` ${TITLE}\n` })], LAUNCH)).toBe(true);
});

test("a call's title is this launch's whether or not Desktop spelled out the ids in it when it named the process", () => {
  for (const [asked, named] of [
    ["Close task_id 42", "Close task id 42"],
    ["Read Session_ID notes", "Read session id notes"],
    ["Close TASK_ID 42", "Close task id 42"],
    ["Read session id notes", "Read session_id notes"],
  ] as const) {
    expect(hasUnansweredCall([keptWith("notice", { title: asked })], { ...LAUNCH, title: named })).toBe(true);
  }
});

test("a call that gave no title, as a card started by its id gives none, may be any launch's", () => {
  expect(hasUnansweredCall([keptWith("notice", { title: undefined })], LAUNCH)).toBe(true);
});

test("an unanswered call is only a notice of a session of the launch's own family that another session left", () => {
  expect(hasUnansweredCall([], LAUNCH)).toBe(false);
  expect(hasUnansweredCall([keptWith("addressed"), keptWith("card")], LAUNCH)).toBe(false);
  expect(hasUnansweredCall([keptWith("notice")], { ...LAUNCH, notes: [THIRD_SESSION] })).toBe(false);
  expect(hasUnansweredCall([keptWith("notice", { asker: CHILD, family: [CHILD, ASKER] })], LAUNCH)).toBe(
    false,
  );
});

test("the one waiting card of the family whose title names the launch's process is the launch's card", () => {
  const card = keptWith("card");

  expect(cardFor([card], LAUNCH)).toEqual({ card, rivals: 0 });
});

test("a card's title and the launch's title are one when Desktop names their processes alike", () => {
  const card = keptWith("card", { title: `  ${TITLE.replace("the", "the\n")}  ` });

  expect(cardFor([card], { ...LAUNCH, title: TITLE }).card).toBe(card);
});

test("two long titles that Desktop cuts to one name are one title, so their cards are rivals or one ask", () => {
  const stem = "b".repeat(NAME_LENGTH);
  const card = keptWith("card", { title: `${stem} first` });

  expect(cardFor([card], { ...LAUNCH, title: `${stem} second` }).card).toBe(card);
});

test("a card of another title, another family or no title is not the launch's", () => {
  const launch = { ...LAUNCH, notes: [ASKER] };

  expect(cardFor([keptWith("card", { title: "Another task" })], launch)).toEqual({
    card: undefined,
    rivals: 0,
  });
  expect(cardFor([keptWith("card", { title: undefined })], launch)).toEqual({ card: undefined, rivals: 0 });
  expect(cardFor([keptWith("card")], { ...launch, notes: [THIRD_SESSION] }).card).toBeUndefined();
  expect(cardFor([keptWith("card")], { ...launch, notes: [] }).card).toBeUndefined();
  expect(cardFor([], launch)).toEqual({ card: undefined, rivals: 0 });
});

test("a launch with no title is never a card's session", () => {
  expect(cardFor([keptWith("card", { title: "" })], { ...LAUNCH, title: "" }).card).toBeUndefined();
  expect(cardFor([keptWith("card")], { ...LAUNCH, title: " \n " }).card).toBeUndefined();
});

test("only a waiting card is a launch's card, not a notice or what is addressed", () => {
  expect(cardFor([keptWith("notice"), keptWith("addressed")], LAUNCH).card).toBeUndefined();
});

test("a card whose family names the launch is the launch's, though another session of the family left it", () => {
  const card = keptWith("card", { asker: OTHER_SESSION, family: [OTHER_SESSION, ASKER] });

  expect(cardFor([card], LAUNCH).card).toBe(card);
});

test("a card a session left is never the card of that session's own launch", () => {
  const card = keptWith("card", { asker: CHILD, family: [CHILD, ASKER] });

  expect(cardFor([card], LAUNCH)).toEqual({ card: undefined, rivals: 0 });
});

test("several cards of one title that ask for the same model and effort give the oldest", () => {
  const oldest = keptWith("card", { madeAtMs: NOW_MS - LATER_MS });
  const middle = keptWith("card", { madeAtMs: NOW_MS });
  const newest = keptWith("card", { madeAtMs: NOW_MS + LATER_MS });

  expect(cardFor([newest, oldest, middle], LAUNCH)).toEqual({ card: oldest, rivals: 0 });
});

test("several cards of one title that ask for different models give none, and say how many it could not choose between", () => {
  const cards = [
    keptWith("card", { model: OPUS, madeAtMs: NOW_MS }),
    keptWith("card", { model: NEON, madeAtMs: NOW_MS + 1 }),
  ];

  expect(cardFor(cards, LAUNCH)).toEqual({ card: undefined, rivals: TWO_CARDS });
});

test("several cards of one title that ask for one model at different efforts give none", () => {
  const cards = [
    keptWith("card", { effort: "low" }),
    keptWith("card", { effort: "max", madeAtMs: NOW_MS + 1 }),
  ];

  expect(cardFor(cards, LAUNCH)).toEqual({ card: undefined, rivals: TWO_CARDS });
});

test("a card of another title is no rival of the launch's card", () => {
  const mine = keptWith("card");
  const other = keptWith("card", { title: "Another task", model: NEON });

  expect(cardFor([mine, other], LAUNCH)).toEqual({ card: mine, rivals: 0 });
});

test("a card whose title Desktop spells out (task_id, Session_ID) still pairs with its launch", () => {
  const card = keptWith("card", { title: "Spelling check task_id and Session_ID", model: OPUS });

  expect(cardFor([card], { ...LAUNCH, title: "Spelling check task id and session id" })).toEqual({
    card,
    rivals: 0,
  });
});

test("two cards differing only by task_id or session_id spelling or case are rivals because Desktop names them alike", () => {
  const underscore = keptWith("card", { title: "Spelling check task_id and Session_ID", model: OPUS });
  const spaced = keptWith("card", {
    title: "Spelling check task id and session id",
    model: NEON,
    madeAtMs: NOW_MS + 1,
  });

  expect(
    cardFor([underscore, spaced], { ...LAUNCH, title: "Spelling check task id and session id" }),
  ).toEqual({
    card: undefined,
    rivals: TWO_CARDS,
  });
});
