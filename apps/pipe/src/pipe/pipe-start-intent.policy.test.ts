import { expect, test } from "bun:test";
import { ASKER, CHILD, FABLE, NOW_MS, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import {
  ADDRESSED_TTL_MS,
  CLAIM_TTL_MS,
  cardLifeMsOf,
  claimOf,
  expiryOf,
  intentOf,
  isRecordFor,
  isRecordOf,
  kindOf,
  NOTICE_TTL_MS,
  type RecordKind,
  recordNameOf,
  SELF_TTL_MS,
  STARTED_TTL_MS,
  type StartClaim,
  startRecordsDirOf,
} from "./pipe-start-intent.policy.ts";

/*
 * What one launcher leaves for another about a `start_session` call (32-pipe-seats.md section 2.1): the records'
 * names by kind, their texts, how long each stands, and the folder they are kept in.
 */

const OTHER_SESSION = "local_0a0a0a0a-1111-4222-8333-444444444444";
const SOON_MS = 1000;
const NOT_A_SESSION = 7;
const DAY_MS = 86_400_000;
const CARD_DAYS = 7;
const THREE_DAYS = 3;
const KINDS: readonly RecordKind[] = ["notice", "addressed", "card", "claim", "started", "self"];

/** The environment a launcher reads its records' folder from. */
function stateEnvOf(
  stateHome: string | undefined,
  home: string | undefined,
): Record<string, string | undefined> {
  return wireOf([
    ["XDG_STATE_HOME", stateHome],
    ["HOME", home],
  ]);
}

function claimWith(more: Partial<StartClaim> = {}): StartClaim {
  return {
    asker: ASKER,
    child: CHILD,
    runsOn: OPUS,
    runsAt: "high",
    setModel: OPUS,
    setEffort: undefined,
    insteadOf: FABLE,
    canApply: true,
    askedModel: OPUS,
    askedEffort: undefined,
    expiresAtMs: NOW_MS + CLAIM_TTL_MS,
    ...more,
  };
}

function intentTextWith(more: Record<string, unknown> = {}): string {
  return JSON.stringify({
    asker: ASKER,
    family: [OTHER_SESSION],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: "max",
    isFromCard: true,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
    ...more,
  });
}

test("an intent reads back whole from its text, with the card it came from marked", () => {
  expect(intentOf(intentTextWith())).toEqual({
    asker: ASKER,
    family: [ASKER, OTHER_SESSION],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: "max",
    isFromCard: true,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
  });
});

test("an intent's text gives its writer first in its family and keeps only real sessions after it", () => {
  const intent = intentOf(intentTextWith({ family: [OTHER_SESSION, "not-a-session", NOT_A_SESSION] }));

  expect(intent?.family).toEqual([ASKER, OTHER_SESSION]);
  expect(intentOf(intentTextWith({ family: undefined }))?.family).toEqual([ASKER]);
  expect(intentOf(intentTextWith({ family: OTHER_SESSION }))?.family).toEqual([ASKER, OTHER_SESSION]);
});

test("an intent needs no title: a call that gave none still leaves what it asked", () => {
  const intent = intentOf(intentTextWith({ title: undefined }));

  expect(intent?.title).toBeUndefined();
  expect(intent?.model).toBe(OPUS);
  expect(intentOf(intentTextWith({ title: "  " }))?.title).toBeUndefined();
});

test("an intent applies only on a true canApply and is from a card only on a true isFromCard", () => {
  const bare = intentOf(
    JSON.stringify({
      asker: ASKER,
      madeAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 1,
      canApply: "yes",
      isFromCard: "yes",
    }),
  );

  expect(bare).toMatchObject({
    askerModel: undefined,
    askerEffort: undefined,
    model: undefined,
    effort: undefined,
    canApply: false,
    isFromCard: false,
  });
  expect(intentOf(intentTextWith({ isFromCard: undefined }))?.isFromCard).toBe(false);
});

test("text that is not one whole intent is no intent", () => {
  expect(intentOf("not json")).toBeUndefined();
  expect(intentOf("[]")).toBeUndefined();
  expect(intentOf(intentTextWith({ asker: "someone" }))).toBeUndefined();
  expect(intentOf(intentTextWith({ asker: undefined }))).toBeUndefined();
  expect(intentOf(intentTextWith({ madeAtMs: "now" }))).toBeUndefined();
  expect(intentOf(intentTextWith({ expiresAtMs: undefined }))).toBeUndefined();
  expect(intentOf(intentTextWith({ expiresAtMs: null }))).toBeUndefined();
});

test("a claim reads back whole from its text", () => {
  const claim = claimWith({
    runsWindow: "[1m]",
    setEffort: "high",
    askedEffort: "max",
    insteadOf: undefined,
  });

  expect(claimOf(JSON.stringify(claim))).toEqual(claim);
});

test("text that is not one whole claim is no claim", () => {
  expect(claimOf("not json")).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), asker: "nobody" }))).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), child: "nobody" }))).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), child: undefined }))).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), expiresAtMs: "never" }))).toBeUndefined();
  expect(claimOf(intentTextWith())).toBeUndefined();
  expect(claimOf(JSON.stringify(claimWith()))).toBeDefined();
});

test("a claim made without canApply true does not apply", () => {
  expect(claimOf(JSON.stringify({ ...claimWith(), canApply: "true" }))?.canApply).toBe(false);
});

test("a record's name says its kind, whose it is and which one, and reads back as that kind alone", () => {
  for (const kind of KINDS) {
    expect(kindOf(recordNameOf(kind, ASKER, CHILD))).toBe(kind);
  }
  expect(recordNameOf("addressed", ASKER, CHILD)).toBe(`a.${ASKER}.${CHILD}.json`);
  expect(new Set(KINDS.map((kind) => recordNameOf(kind, ASKER, CHILD))).size).toBe(KINDS.length);
});

test("a name that is no record's name has no kind", () => {
  expect(kindOf(`${recordNameOf("claim", ASKER, CHILD)}.tmp`)).toBeUndefined();
  expect(kindOf(`i.${ASKER}.one.json`)).toBeUndefined();
  expect(kindOf("notes.txt")).toBeUndefined();
  expect(kindOf("")).toBeUndefined();
});

test("a record is of the session that left it only for that session, and only for its own kind", () => {
  const notice = recordNameOf("notice", ASKER, "one");
  const card = recordNameOf("card", ASKER, "task_1");

  expect(isRecordOf(notice, "notice", ASKER)).toBe(true);
  expect(isRecordOf(notice, "notice", OTHER_SESSION)).toBe(false);
  expect(isRecordOf(notice, "card", ASKER)).toBe(false);
  expect(isRecordOf(card, "card", ASKER)).toBe(true);
  expect(isRecordOf(`${card}.tmp`, "card", ASKER)).toBe(false);
});

test("what is addressed to a session, and its claim, are that session's whoever left them", () => {
  const addressed = recordNameOf("addressed", ASKER, CHILD);
  const claim = recordNameOf("claim", ASKER, CHILD);

  expect(isRecordFor(addressed, "addressed", CHILD)).toBe(true);
  expect(isRecordFor(addressed, "addressed", OTHER_SESSION)).toBe(false);
  expect(isRecordFor(claim, "claim", CHILD)).toBe(true);
  expect(isRecordFor(claim, "claim", OTHER_SESSION)).toBe(false);
  expect(isRecordFor(claim, "addressed", CHILD)).toBe(false);
  expect(isRecordFor(`${addressed}.tmp`, "addressed", CHILD)).toBe(false);
});

test("a record's text says when it stops counting, and text that does not say gives nothing", () => {
  expect(expiryOf(intentTextWith())).toBe(NOW_MS + SOON_MS);
  expect(expiryOf(JSON.stringify(claimWith()))).toBe(NOW_MS + CLAIM_TTL_MS);
  expect(expiryOf("not json")).toBeUndefined();
  expect(expiryOf(intentTextWith({ expiresAtMs: "never" }))).toBeUndefined();
  expect(expiryOf(intentTextWith({ expiresAtMs: null }))).toBeUndefined();
});

test("a card's life is what Desktop's answer says, in days or one day, else Desktop's seven days", () => {
  expect(cardLifeMsOf(`Card shown. It expires in ${THREE_DAYS} days.`)).toBe(THREE_DAYS * DAY_MS);
  expect(cardLifeMsOf("Card shown. It expires in 1 day.")).toBe(DAY_MS);
  expect(cardLifeMsOf("Card shown. task_id: task_1")).toBe(CARD_DAYS * DAY_MS);
});

test("a card's life is Desktop's seven days when the answer's number is none a card could last", () => {
  expect(cardLifeMsOf("It expires in 0 days.")).toBe(CARD_DAYS * DAY_MS);
  expect(cardLifeMsOf(`It expires in ${"9".repeat(CARD_DAYS * THREE_DAYS)} days.`)).toBe(CARD_DAYS * DAY_MS);
});

test("each kind of record lasts as long as what depends on it can wait", () => {
  // A mark that a first launch is over outlasts what is addressed, so a later launch never takes it.
  expect(STARTED_TTL_MS).toBeGreaterThan(ADDRESSED_TTL_MS);
  // A proposer's word on its model outlasts a card with Desktop's own lifetime.
  expect(SELF_TTL_MS).toBeGreaterThan(CARD_DAYS * DAY_MS);
  // A notice only bounds what a launcher that died mid-call leaves behind.
  expect(NOTICE_TTL_MS).toBeLessThan(ADDRESSED_TTL_MS);
});

test("the folder is under the state home when it is an absolute path, with trailing slashes dropped", () => {
  expect(startRecordsDirOf(stateEnvOf("/var/state//", "/home/user"))).toBe("/var/state/seatd-pipe/starts");
});

test("the folder falls back to the home's .local/state when the state home is absent, blank or relative", () => {
  const folder = "/home/user/.local/state/seatd-pipe/starts";

  expect(startRecordsDirOf(stateEnvOf(undefined, "/home/user/"))).toBe(folder);
  expect(startRecordsDirOf(stateEnvOf("  ", "/home/user"))).toBe(folder);
  expect(startRecordsDirOf(stateEnvOf("state", "/home/user"))).toBe(folder);
});

test("there is no folder without an absolute state home or home", () => {
  expect(startRecordsDirOf({})).toBeUndefined();
  expect(startRecordsDirOf(stateEnvOf(undefined, "relative/home"))).toBeUndefined();
  expect(startRecordsDirOf(stateEnvOf("relative", ""))).toBeUndefined();
});
