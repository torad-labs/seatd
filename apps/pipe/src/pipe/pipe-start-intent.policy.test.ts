import { expect, test } from "bun:test";
import { ASKER, CHILD, FABLE, NOW_MS, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import { startAskOf } from "./pipe-start-call.policy.ts";
import {
  claimNameOf,
  claimOf,
  intentNameOf,
  intentOf,
  isClaimFor,
  isIntentBy,
  isIntentName,
  RECORD_TTL_MS,
  type StartClaim,
  startRecordsDirOf,
} from "./pipe-start-intent.policy.ts";
import { leaveIntent as writeIntent } from "./pipe-start-intents.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";

/*
 * What one launcher leaves for another about a `start_session` call (32-pipe-seats.md section 2.1): the records'
 * names and texts, the folder they are kept in, and the note the asking program is told with Desktop's answer.
 */

const OTHER_SESSION = "local_0a0a0a0a-1111-4222-8333-444444444444";
const WRITER_ID = "3f2c";
const SOON_MS = 1000;
const NOT_A_SESSION = 7;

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
    expiresAtMs: NOW_MS + RECORD_TTL_MS,
    ...more,
  };
}

function intentTextWith(more: Record<string, unknown> = {}): string {
  return JSON.stringify({
    asker: ASKER,
    family: [ASKER, OTHER_SESSION],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: "max",
    taskId: "task_1",
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
    ...more,
  });
}

test("an intent the writer leaves reads back whole from its record", () => {
  const store = createMemoryStartRecords();
  const ask = startAskOf({ model: OPUS, effort: "max", title: TITLE });
  const name = writeIntent(
    {
      hostSession: ASKER,
      args: ["--effort=high"],
      family: [OTHER_SESSION],
      store,
      now: () => NOW_MS,
      uuid: () => WRITER_ID,
    },
    ask,
    { askerModel: FABLE, canApply: true },
  );

  expect(name).toBe(intentNameOf(ASKER, WRITER_ID));
  const intent = intentOf(store.read(name ?? "") ?? "");

  expect(intent?.family).toContain(OTHER_SESSION);
  expect(intent).toEqual({
    asker: ASKER,
    family: expect.arrayContaining([ASKER, OTHER_SESSION]),
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: "max",
    taskId: undefined,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + RECORD_TTL_MS,
  });
});

test("an intent's text gives its writer first in its family and keeps only real sessions after it", () => {
  const intent = intentOf(intentTextWith({ family: [OTHER_SESSION, "not-a-session", NOT_A_SESSION] }));

  expect(intent?.family).toEqual([ASKER, OTHER_SESSION]);
  expect(intentOf(intentTextWith({ family: undefined }))?.family).toEqual([ASKER]);
  expect(intentOf(intentTextWith({ family: OTHER_SESSION }))?.family).toEqual([ASKER, OTHER_SESSION]);
});

test("an intent keeps its optional parts only when the text has them, and applies only on a true canApply", () => {
  const bare = intentOf(
    JSON.stringify({
      asker: ASKER,
      title: TITLE,
      madeAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 1,
      canApply: "yes",
    }),
  );

  expect(bare).toMatchObject({
    askerModel: undefined,
    askerEffort: undefined,
    model: undefined,
    effort: undefined,
    taskId: undefined,
    canApply: false,
  });
  expect(intentOf(intentTextWith())?.taskId).toBe("task_1");
});

test("text that is not one whole intent is no intent", () => {
  expect(intentOf("not json")).toBeUndefined();
  expect(intentOf("[]")).toBeUndefined();
  expect(intentOf(intentTextWith({ asker: "someone" }))).toBeUndefined();
  expect(intentOf(intentTextWith({ asker: undefined }))).toBeUndefined();
  expect(intentOf(intentTextWith({ title: "  " }))).toBeUndefined();
  expect(intentOf(intentTextWith({ madeAtMs: "now" }))).toBeUndefined();
  expect(intentOf(intentTextWith({ expiresAtMs: undefined }))).toBeUndefined();
  expect(intentOf(intentTextWith({ expiresAtMs: null }))).toBeUndefined();
});

test("a claim reads back whole from its text", () => {
  const claim = claimWith({ setEffort: "high", askedEffort: "max", insteadOf: undefined });

  expect(claimOf(JSON.stringify(claim))).toEqual(claim);
});

test("text that is not one whole claim is no claim", () => {
  const text = JSON.stringify(claimWith());

  expect(claimOf("not json")).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), asker: "nobody" }))).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), child: "nobody" }))).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), child: undefined }))).toBeUndefined();
  expect(claimOf(JSON.stringify({ ...claimWith(), expiresAtMs: "never" }))).toBeUndefined();
  expect(claimOf(intentTextWith())).toBeUndefined();
  expect(claimOf(text)).toBeDefined();
});

test("a claim made without canApply true does not apply", () => {
  expect(claimOf(JSON.stringify({ ...claimWith(), canApply: "true" }))?.canApply).toBe(false);
});

test("record names say who wrote them and which kind they are", () => {
  const intentName = intentNameOf(ASKER, WRITER_ID);
  const claimName = claimNameOf(ASKER, CHILD);

  expect(isIntentName(intentName)).toBe(true);
  expect(isIntentName(claimName)).toBe(false);
  expect(isIntentName("i.x.json.bak")).toBe(false);
  expect(isIntentBy(intentName, ASKER)).toBe(true);
  expect(isIntentBy(intentName, OTHER_SESSION)).toBe(false);
  expect(isIntentBy(claimName, ASKER)).toBe(false);
  expect(isClaimFor(claimName, ASKER)).toBe(true);
  expect(isClaimFor(claimName, OTHER_SESSION)).toBe(false);
  expect(isClaimFor(intentName, ASKER)).toBe(false);
  expect(isClaimFor(`${claimName}.tmp`, ASKER)).toBe(false);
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
