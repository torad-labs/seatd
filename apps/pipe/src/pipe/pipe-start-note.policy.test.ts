import { expect, test } from "bun:test";
import { ASKER, CHILD, FABLE, NEON, NOW_MS, OPUS } from "./_pipe-start-scene.ts";
import { RECORD_TTL_MS, type StartClaim, startNoteOf } from "./pipe-start-intent.policy.ts";

/*
 * The note the asking program is told with Desktop's answer to its `start_session` call (32-pipe-seats.md section
 * 2.1): what the new session started on, or plainly why it is not on what was asked.
 */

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

test("a note for a session whose launcher has not started here yet says it is not confirmed on what was asked", () => {
  const note = startNoteOf({ model: OPUS, effort: "high" }, { claim: undefined });

  expect(note).toContain("has not started on this machine yet");
  expect(note).toContain("not confirmed");
  expect(note).toContain(`"${OPUS}" at high effort`);
});

test("a note for a claim on the model asked says it started on it as asked, naming what was asked", () => {
  const note = startNoteOf({ model: OPUS, effort: undefined }, { claim: claimWith() });

  expect(note).toContain("started on");
  expect(note).toContain(`"${OPUS}"`);
  expect(note).toContain("as asked");
  expect(note).not.toContain("not updated");
});

test("a note counts a model asked in another form as the model it runs on", () => {
  const note = startNoteOf(
    { model: "claude-opus-5-5-20261101", effort: undefined },
    { claim: claimWith({ runsOn: OPUS }) },
  );

  expect(note).toContain("as asked");
});

test("a note for a claim that runs at the effort asked says it started as asked", () => {
  const note = startNoteOf(
    { model: NEON, effort: "high" },
    { claim: claimWith({ runsOn: NEON, setModel: NEON, runsAt: "high" }) },
  );

  expect(note).toContain("as asked");
  expect(note).toContain("high effort");
});

test("a note for a claim whose effort is below the one asked says the effort it runs at and that it is not what was asked", () => {
  const note = startNoteOf(
    { model: NEON, effort: "max" },
    { claim: claimWith({ runsOn: NEON, setModel: NEON, setEffort: "high", runsAt: "high" }) },
  );

  expect(note).toContain(`"${NEON}"`);
  expect(note).toContain("at high effort");
  expect(note).toContain("not max");
  expect(note).not.toContain("as asked");
});

test("a note for a claim with no effort of its own says the effort it started at is Desktop's default", () => {
  const note = startNoteOf({ model: OPUS, effort: "max" }, { claim: claimWith({ runsAt: undefined }) });

  expect(note).toContain("Desktop's default");
  expect(note).toContain("not max");
});

test("a note for a claim that could not be applied says the session was not in bypass permissions mode", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: claimWith({ canApply: false, runsOn: FABLE, setModel: undefined }) },
  );

  expect(note).toContain("bypass permissions");
  expect(note).toContain(`"${FABLE}"`);
  expect(note).toContain(`"${OPUS}"`);
  expect(note).not.toContain("as asked");
});

test("a note for a claim that could not be applied says so too when only the effort asked was not reached", () => {
  const note = startNoteOf(
    { model: OPUS, effort: "max" },
    { claim: claimWith({ canApply: false, setModel: undefined, runsAt: "high" }) },
  );

  expect(note).toContain("bypass permissions");
  expect(note).toContain("max effort");
});

test("a claim that could not be applied but already ran on what was asked is told as asked", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: claimWith({ canApply: false, runsOn: OPUS, setModel: undefined }) },
  );

  expect(note).toContain("as asked");
  expect(note).not.toContain("bypass permissions");
});

test("a note for a claim on another model says which model the session runs on instead", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: claimWith({ runsOn: FABLE, setModel: undefined }) },
  );

  expect(note).toContain(`runs on "${FABLE}"`);
  expect(note).toContain(`not "${OPUS}"`);
  expect(note).toContain("another model was picked");
  expect(note).not.toContain("bypass permissions");
  expect(note).not.toContain("as asked");
});

test("a note for a claim with no model says the session runs on Desktop's default", () => {
  const note = startNoteOf({ model: OPUS, effort: undefined }, { claim: claimWith({ runsOn: undefined }) });

  expect(note).toContain("Desktop's default");
});

test("a note for a claim on the model asked says Desktop's own record was not updated when it was not", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: claimWith(), unrecorded: "Unknown model" },
  );

  expect(note).toContain("as asked");
  expect(note).toContain("Desktop's own record");
  expect(note).toContain("not updated");
  expect(note).toContain("Unknown model");
  expect(note).toContain("get_session");
});

test("a note for a lower effort says Desktop's own record was not updated when it was not", () => {
  const note = startNoteOf(
    { model: OPUS, effort: "max" },
    { claim: claimWith({ runsAt: "high" }), unrecorded: "No such session" },
  );

  expect(note).toContain("not max");
  expect(note).toContain("No such session");
});

test("a call that asked for an effort alone is told what it asked in effort alone", () => {
  const note = startNoteOf({ model: undefined, effort: "low" }, { claim: claimWith({ runsAt: "low" }) });

  expect(note).toContain("low effort");
  expect(note).toContain("as asked");
});
