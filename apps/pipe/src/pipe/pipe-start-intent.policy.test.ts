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
const PREFIXES: readonly (readonly [RecordKind, string])[] = [
  ["notice", "n"],
  ["addressed", "a"],
  ["card", "k"],
  ["claim", "c"],
  ["started", "s"],
  ["self", "m"],
];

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
test("an intent round-trips with its writer first and only real sessions after it", () => {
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

  // A minimal record grants neither bypass nor a card launch on truthy strings.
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

test("a claim round-trips its actual settings without granting authority to truthy strings", () => {
  const claim = claimWith({
    runsWindow: "[1m]",
    setEffort: "high",
    askedEffort: "max",
    insteadOf: undefined,
  });
  expect(claimOf(JSON.stringify(claim))).toEqual(claim);
  expect(claimOf(JSON.stringify({ ...claimWith(), canApply: "true" }))?.canApply).toBe(false);
});

test("expiry is readable independently, but each record must be complete for its own reader", () => {
  const base = claimWith();
  for (const [text, expiry] of [
    ["not json", undefined],
    ["[]", undefined],
    ...[undefined, null, "never"].flatMap((expiresAtMs) => [
      [intentTextWith({ expiresAtMs }), undefined] as const,
      [JSON.stringify({ ...base, expiresAtMs }), undefined] as const,
    ]),
    ...[{ asker: "someone" }, { asker: undefined }, { madeAtMs: "now" }].map(
      (more) => [intentTextWith(more), NOW_MS + SOON_MS] as const,
    ),
    ...[{ asker: "nobody" }, { child: "nobody" }, { child: undefined }].map(
      (more) => [JSON.stringify({ ...base, ...more }), base.expiresAtMs] as const,
    ),
  ] as const) {
    expect(expiryOf(text), text).toBe(expiry);
    expect(intentOf(text), text).toBeUndefined();
    expect(claimOf(text), text).toBeUndefined();
  }
  const intent = intentTextWith();
  const claim = JSON.stringify(base);
  expect(expiryOf(intent)).toBe(NOW_MS + SOON_MS);
  expect(expiryOf(claim)).toBe(base.expiresAtMs);
  expect(claimOf(intent)).toBeUndefined();
  expect(intentOf(claim)).toBeUndefined();
  expect(claimOf(claim)).toEqual(base);
});

test("each record names its kind and owner; a temp file or a different owner never matches", () => {
  for (const [kind, prefix] of PREFIXES) {
    const name = recordNameOf(kind, ASKER, CHILD);
    expect(name, kind).toBe(`${prefix}.${ASKER}.${CHILD}.json`);
    expect(kindOf(name), kind).toBe(kind);
    expect(isRecordOf(name, kind, ASKER), kind).toBe(true);
    expect(isRecordOf(name, kind, OTHER_SESSION), kind).toBe(false);
    expect(isRecordOf(`${name}.tmp`, kind, ASKER), kind).toBe(false);
    expect(kindOf(`${name}.tmp`), kind).toBeUndefined();
  }
  const notice = recordNameOf("notice", ASKER, "one");
  const card = recordNameOf("card", ASKER, "task_1");
  expect(isRecordOf(notice, "notice", ASKER)).toBe(true);
  expect(isRecordOf(notice, "notice", OTHER_SESSION)).toBe(false);
  expect(isRecordOf(notice, "card", ASKER)).toBe(false);
  expect(isRecordOf(card, "card", ASKER)).toBe(true);
  expect(isRecordOf(`${card}.tmp`, "card", ASKER)).toBe(false);
  for (const name of [`i.${ASKER}.one.json`, "notes.txt", ""]) {
    expect(kindOf(name), name).toBeUndefined();
  }
});

test("addressed records and claims select the recipient independently of the writer", () => {
  for (const [kind, other] of [
    ["addressed", "claim"],
    ["claim", "addressed"],
  ] as const) {
    const name = recordNameOf(kind, ASKER, CHILD);
    expect(isRecordFor(name, kind, CHILD), kind).toBe(true);
    expect(isRecordFor(name, kind, OTHER_SESSION), kind).toBe(false);
    expect(isRecordFor(name, other, CHILD), kind).toBe(false);
    expect(isRecordFor(`${name}.tmp`, kind, CHILD), kind).toBe(false);
  }
});

test("a card's life is what Desktop's answer says, in days or one day, else Desktop's seven days", () => {
  expect(cardLifeMsOf(`Card shown. It expires in ${THREE_DAYS} days.`)).toBe(THREE_DAYS * DAY_MS);
  expect(cardLifeMsOf("Card shown. It expires in 1 day.")).toBe(DAY_MS);
  expect(cardLifeMsOf("Card shown. task_id: task_1")).toBe(CARD_DAYS * DAY_MS);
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
test("records prefer the absolute state home, otherwise an absolute home is required", () => {
  expect(startRecordsDirOf(stateEnvOf("/var/state//", "/home/user"))).toBe("/var/state/seatd-pipe/starts");
  const folder = "/home/user/.local/state/seatd-pipe/starts";

  expect(startRecordsDirOf(stateEnvOf(undefined, "/home/user/"))).toBe(folder);
  expect(startRecordsDirOf(stateEnvOf("  ", "/home/user"))).toBe(folder);
  expect(startRecordsDirOf(stateEnvOf("state", "/home/user"))).toBe(folder);
  expect(startRecordsDirOf({})).toBeUndefined();
  expect(startRecordsDirOf(stateEnvOf(undefined, "relative/home"))).toBeUndefined();
  expect(startRecordsDirOf(stateEnvOf("relative", ""))).toBeUndefined();
});
