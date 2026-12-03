import { expect, test } from "bun:test";
import { ASKER, CHILD, desktopArgs, FABLE, NOTES_ROOT, NOW_MS, OPUS, TITLE } from "./_pipe-start-scene.ts";
import type { KeptIntent, StartIntent } from "./pipe-start-intent.policy.ts";
import { intentFor, isFirstLaunch, isSameTitle, notesSessionsOf } from "./pipe-start-launch.policy.ts";

/*
 * How the launcher of a session Desktop has just started finds the intent left for it and starts its program by it
 * (32-pipe-seats.md section 2.1): which intent is the launch's, and which of Desktop's model and effort an intent
 * may replace.
 */

const OTHER_SESSION = "local_0a0a0a0a-1111-4222-8333-444444444444";
const THIRD_SESSION = "local_9b9b9b9b-5555-4666-8777-888888888888";
const SOON_MS = 1000;
const LATER_MS = 5000;
const LATEST_MS = 9000;
const SHORT_CUT = 23;
const LONG_CUT = 40;
const LONG_TITLE = "Audit the pipe's start path for the model that Desktop drops";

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
    taskId: undefined,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
    ...more,
  };
}

function keptWith(name: string, more: Partial<StartIntent> = {}): KeptIntent {
  return { name, intent: intentWith(more) };
}

test("two titles are one once Desktop's cleaning is undone: spacing, line breaks and quotes", () => {
  expect(isSameTitle("Audit  the\n pipe", "Audit the pipe")).toBe(true);
  expect(isSameTitle("  Audit the pipe  ", "Audit the pipe")).toBe(true);
  expect(isSameTitle("Fix `x` now", "Fix 'x' now")).toBe(true);
  expect(isSameTitle("Audit ⏎ the pipe", "Audit the pipe")).toBe(true);
  expect(isSameTitle("Audit\tthe\u0007pipe", "Audit the pipe")).toBe(true);
  expect(isSameTitle("Read session_id notes", "Read session id notes")).toBe(true);
});

test("a different title is not the same session's", () => {
  expect(isSameTitle("Audit the pipe", "Audit the launcher")).toBe(false);
  expect(isSameTitle("Audit the pipe", "audit the pipe")).toBe(false);
});

test("a title with nothing in it names no session", () => {
  expect(isSameTitle("", "")).toBe(false);
  expect(isSameTitle(" \n ", "")).toBe(false);
});

test("a process name cut short at 24 characters or more is the title it was cut from", () => {
  const cut = LONG_TITLE.slice(0, 24);

  expect(isSameTitle(cut, LONG_TITLE)).toBe(true);
  expect(isSameTitle(LONG_TITLE, cut)).toBe(true);
  expect(isSameTitle(LONG_TITLE.slice(0, LONG_CUT), LONG_TITLE)).toBe(true);
});

test("a short prefix of a title is not that title", () => {
  expect(isSameTitle(LONG_TITLE.slice(0, SHORT_CUT), LONG_TITLE)).toBe(false);
  expect(isSameTitle("Audit", LONG_TITLE)).toBe(false);
});

test("a long start that is not the title's beginning is not that title", () => {
  expect(isSameTitle(`x${LONG_TITLE.slice(1, LONG_CUT)}`, LONG_TITLE)).toBe(false);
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

test("a launch is a first launch unless it resumes a session, in either spelling", () => {
  expect(isFirstLaunch(desktopArgs({ model: FABLE }))).toBe(true);
  expect(isFirstLaunch(["--resume", CHILD])).toBe(false);
  expect(isFirstLaunch([`--resume=${CHILD}`])).toBe(false);
});

test("an intent for the launch's title from a session of its notes family is the launch's", () => {
  const kept = [keptWith("i.one")];

  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [ASKER] })?.name).toBe("i.one");
  expect(intentFor(kept, { child: CHILD, title: `  ${TITLE}\n`, notes: [ASKER] })?.name).toBe("i.one");
});

test("an intent whose family includes a session the launch's notes name is the launch's, though another wrote it", () => {
  const kept = [keptWith("i.one", { family: [ASKER, OTHER_SESSION] })];

  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [OTHER_SESSION] })?.name).toBe("i.one");
});

test("an intent of another title or another family is not the launch's", () => {
  const kept = [keptWith("i.one")];

  expect(intentFor(kept, { child: CHILD, title: "Another task", notes: [ASKER] })).toBeUndefined();
  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [THIRD_SESSION] })).toBeUndefined();
  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [] })).toBeUndefined();
  expect(intentFor([], { child: CHILD, title: TITLE, notes: [ASKER] })).toBeUndefined();
});

test("an intent a session left is never taken by that session's own launch", () => {
  const kept = [keptWith("i.own", { asker: CHILD, family: [CHILD, ASKER] })];

  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [ASKER] })).toBeUndefined();
});

test("the newest of several intents for one title is the one taken", () => {
  const kept = [
    keptWith("i.older", { madeAtMs: NOW_MS - LATER_MS }),
    keptWith("i.newest", { madeAtMs: NOW_MS + LATER_MS }),
    keptWith("i.middle", { madeAtMs: NOW_MS }),
  ];

  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [ASKER] })?.name).toBe("i.newest");
});

test("an intent by the writer the notes folder names comes before a newer one by another session of the family", () => {
  const kept = [
    keptWith("i.other", {
      asker: OTHER_SESSION,
      family: [OTHER_SESSION, ASKER],
      madeAtMs: NOW_MS + LATEST_MS,
    }),
    keptWith("i.writer", { madeAtMs: NOW_MS }),
  ];

  expect(intentFor(kept, { child: CHILD, title: TITLE, notes: [ASKER] })?.name).toBe("i.writer");
});
