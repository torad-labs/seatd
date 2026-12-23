import { expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import { readAliveResult, readQuiesceResult } from "./verb-results-roster.ts";
import {
  readKillResult,
  readReadScreenResult,
  readResizeResult,
  readSubmitResult,
} from "./verb-results-seat-input.ts";
import { readAttachTokenMintResult } from "./verb-results-session.ts";
import { readSpawnResult } from "./verb-results-spawn.ts";

/** An attach or seat token is 64 characters. */
const TOKEN_LENGTH = 64;
/** An extension field whose value is a number, which the core passes on as sent. */
const PROBE_ID = 7;

test("spawn separates the complete core identity from ordered extension fields", () => {
  const identity = { seat: "builder-a", pid: 4242, token: "a".repeat(TOKEN_LENGTH) };
  expect<unknown>(readSpawnResult(identity)).toEqual(accepts({ ...identity, extensionFields: [] }));
  expect<unknown>(readSpawnResult({ ...identity, probeId: PROBE_ID, extra: { a: 1 } })).toEqual(
    accepts({
      ...identity,
      extensionFields: [
        ["probeId", PROBE_ID],
        ["extra", { a: 1 }],
      ],
    }),
  );
  expect(requiredFieldViolations(readSpawnResult, identity)).toEqual([]);
  expect<unknown>(readSpawnResult(false)).toEqual(refusal("reply result is not an object"));
});

test("submission requires evidence on success and failure; a missing flag is not success", () => {
  const evidence = { attempts: 2, screenHash: "abc" };
  expect(requiredFieldViolations(readSubmitResult, evidence)).toEqual([]);
  expect<unknown>(readSubmitResult({ ...evidence, submitted: true })).toEqual(
    accepts({ ...evidence, isSubmitted: true }),
  );
  expect<unknown>(readSubmitResult({ ...evidence, submitted: false, future: true })).toEqual(
    accepts({ ...evidence, isSubmitted: false }),
  );
  expect<unknown>(readSubmitResult(evidence)).toEqual(accepts({ ...evidence, isSubmitted: false }));
});

test("a screen needs its hash and only a matching hash can omit the frame", () => {
  const screen = { frame: "a line\n", hash: "abc" };
  expect<unknown>(readReadScreenResult(screen)).toEqual(accepts(screen));
  expect(requiredFieldViolations(readReadScreenResult, screen)).toEqual([]);
  expect<unknown>(readReadScreenResult({ unchanged: true, hash: screen.hash, future: true })).toEqual(
    accepts({ isUnchanged: true, hash: screen.hash }),
  );
  expect<unknown>(readReadScreenResult({ unchanged: true })).toEqual(refusal("reply has no hash"));
});

test("only a viewport resize must echo both dimensions", () => {
  const grid = { cols: 80, rows: 24 };
  expect<unknown>(readResizeResult({})).toEqual(accepts({}));
  expect<unknown>(readResizeResult({ viewport: true, ...grid, future: true })).toEqual(
    accepts({ isViewport: true, ...grid }),
  );
  expect(requiredFieldViolations((fields) => readResizeResult({ viewport: true, ...fields }), grid)).toEqual(
    [],
  );
});

test("kill and alive ignore unrelated flags and never infer success from the other flag", () => {
  const status = { killed: true, alive: false };
  expect<unknown>(readKillResult(status)).toEqual(accepts({ isKilled: true }));
  expect<unknown>(readAliveResult(status)).toEqual(accepts({ isAlive: false }));
  expect<unknown>(readAliveResult({ alive: true, future: true })).toEqual(accepts({ isAlive: true }));
});

test("an attach token needs the whole grant including expiry and seat", () => {
  const grant = {
    token: "b".repeat(TOKEN_LENGTH),
    principal: "attach:builder-a:m-1",
    seat: "builder-a",
    mintId: "m-1",
    expiresAtMs: 1_700_000_060_000,
  };
  expect<unknown>(readAttachTokenMintResult({ ...grant, future: true })).toEqual(accepts(grant));
  expect(requiredFieldViolations(readAttachTokenMintResult, grant)).toEqual([]);
});

test("quiescing distinguishes a clean stop from forcing a wedged handler", () => {
  expect<unknown>(readQuiesceResult({ quiesced: true })).toEqual(
    accepts({ isQuiesced: true, isForced: undefined }),
  );
  expect<unknown>(readQuiesceResult({ quiesced: true, forced: true, future: true })).toEqual(
    accepts({ isQuiesced: true, isForced: true }),
  );
  expect<unknown>(readQuiesceResult({})).toEqual(refusal("reply has no quiesced"));
});
