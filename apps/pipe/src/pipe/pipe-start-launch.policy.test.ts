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
test("Desktop cleans punctuation, whitespace and invisible characters but preserves joiners in names", () => {
  expect(processNameOf("Audit  the\n pipe")).toBe("Audit the pipe");
  expect(processNameOf("  Audit the pipe  ")).toBe("Audit the pipe");
  expect(processNameOf("Fix `x` now")).toBe("Fix 'x' now");
  expect(processNameOf("Audit ⏎ the pipe")).toBe("Audit the pipe");
  expect(processNameOf("Audit\tthe\u0007pipe")).toBe("Audit the pipe");
  expect(processNameOf("Read session_id notes")).toBe("Read session id notes");
  expect(processNameOf("Audit\u200bthe pipe")).toBe("Auditthe pipe");
  expect(processNameOf(`Family ${FAMILY}`)).toBe(`Family ${FAMILY}`);
  expect(processNameOf("")).toBe("");
  expect(processNameOf(" \n ")).toBe("");
});
test("Desktop cuts at 64 graphemes without splitting a character or leaving trailing space", () => {
  const limit = "a".repeat(NAME_LENGTH);
  const stem = limit.slice(1);
  const long = "a".repeat(NAME_LENGTH + FAMILY_MEMBERS);
  expect(processNameOf(limit)).toBe(limit);
  expect(processNameOf(long)).toBe(limit);
  expect(processNameOf(`${long} more`)).toBe(limit);
  expect(processNameOf(`${stem}${FAMILY}${FAMILY}`)).toBe(`${stem}${FAMILY}`);
  expect(processNameOf(`${stem} after`)).toBe(stem);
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
  expect(notesSessionsOf([])).toEqual([]);
  expect(notesSessionsOf(["--add-dir", "/home/user/project"])).toEqual([]);
  expect(notesSessionsOf([`--add-dir=${NOTES_ROOT}/not-a-session`])).toEqual([]);
  expect(notesSessionsOf([`--other=${NOTES_ROOT}/${ASKER}`, "--add-dir"])).toEqual([]);
});

test("only whole resume or continue flags make this a later launch", () => {
  expect(isFirstLaunch(desktopArgs({ model: FABLE }))).toBe(true);
  expect(isFirstLaunch(["--resume", CHILD])).toBe(false);
  expect(isFirstLaunch([`--resume=${CHILD}`])).toBe(false);
  expect(isFirstLaunch(["-r", CHILD])).toBe(false);
  expect(isFirstLaunch(["--continue"])).toBe(false);
  expect(isFirstLaunch(["-c"])).toBe(false);
  expect(isFirstLaunch(["--resumed"])).toBe(true);
  expect(isFirstLaunch(["--continued", "-cat"])).toBe(true);
});
test("notices and cards belong to another family member and cannot stand in for each other", () => {
  const sibling = { asker: OTHER_SESSION, family: [OTHER_SESSION, ASKER] };
  const card = keptWith("card", sibling);
  const own = { asker: CHILD, family: [CHILD, ASKER] };
  const others = [keptWith("notice"), keptWith("addressed"), keptWith("card", own)];
  const empty = { card: undefined, rivals: 0 };
  expect(hasUnansweredCall([], LAUNCH)).toBe(false);
  expect(cardFor([], LAUNCH)).toEqual(empty);
  expect(hasUnansweredCall([keptWith("addressed"), keptWith("card")], LAUNCH)).toBe(false);
  expect(hasUnansweredCall([keptWith("notice", own)], LAUNCH)).toBe(false);
  expect(hasUnansweredCall([keptWith("notice", { family: sibling.family })], LAUNCH)).toBe(true);
  expect(cardFor(others, LAUNCH)).toEqual(empty);
  expect(cardFor([...others, card], LAUNCH).card).toBe(card);
  for (const notes of [[THIRD_SESSION], []]) {
    const launch = { ...LAUNCH, notes };
    expect(hasUnansweredCall([keptWith("notice")], launch)).toBe(false);
    expect(cardFor([keptWith("card")], launch)).toEqual(empty);
  }
});

test("a missing title may hold a notice but never identifies a card", () => {
  for (const [asked, title, waiting] of [
    ["Another task", TITLE, false],
    [undefined, TITLE, true],
    ["", "", true],
    [TITLE, " \n ", true],
  ] as const) {
    const launch = { ...LAUNCH, title };
    const label = `${asked} vs ${title}`;
    expect(hasUnansweredCall([keptWith("notice", { title: asked })], launch), label).toBe(waiting);
    expect(cardFor([keptWith("card", { title: asked })], launch), label).toEqual({
      card: undefined,
      rivals: 0,
    });
  }
});

test("the same normalized process name holds a notice, selects a single card and detects rivals", () => {
  const stem = "b".repeat(NAME_LENGTH);
  for (const [asked, named] of [
    [TITLE, TITLE],
    [` ${TITLE}\n`, TITLE],
    ["Close task_id 42", "Close task id 42"],
    ["Read Session_ID notes", "Read session id notes"],
    ["Close TASK_ID 42", "Close task id 42"],
    ["Read session id notes", "Read session_id notes"],
    [`  ${TITLE.replace("the", "the\n")}  `, TITLE],
    [`${stem} first`, `${stem} second`],
    ["Spelling check task_id and Session_ID", "Spelling check task id and session id"],
  ] as const) {
    const launch = { ...LAUNCH, title: named };
    const card = keptWith("card", { title: asked });
    expect(hasUnansweredCall([keptWith("notice", { title: asked })], launch), asked).toBe(true);
    const match = cardFor([card], launch);
    expect(match, asked).toEqual({ card, rivals: 0 });
    expect(match.card, asked).toBe(card);
    const second = keptWith("card", { title: named, model: NEON, madeAtMs: NOW_MS + 1 });
    expect(cardFor([card, second], launch), asked).toEqual({ card: undefined, rivals: TWO_CARDS });
  }
});

test("several cards of one title give the oldest when they ask for one model and effort, and none when either differs", () => {
  const oldest = keptWith("card", { madeAtMs: NOW_MS - LATER_MS });
  const middle = keptWith("card", { madeAtMs: NOW_MS });
  const newest = keptWith("card", { madeAtMs: NOW_MS + LATER_MS });

  const elsewhere = keptWith("card", { title: "Another task", model: NEON });
  const harder = keptWith("card", { effort: "max", madeAtMs: NOW_MS });
  expect(cardFor([newest, oldest, middle, elsewhere], LAUNCH)).toEqual({ card: oldest, rivals: 0 });
  expect(cardFor([oldest, harder, elsewhere], LAUNCH)).toEqual({ card: undefined, rivals: TWO_CARDS });
});
