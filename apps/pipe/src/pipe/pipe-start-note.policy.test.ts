import { expect, test } from "bun:test";
import { ASKER, CHILD, FABLE, NEON, NOW_MS, OPUS } from "./_pipe-start-scene.ts";
import { CLAIM_TTL_MS, type StartClaim } from "./pipe-start-intent.policy.ts";
import { cardNoteOf, startNoteOf, unkeptNoteOf } from "./pipe-start-note.policy.ts";

/*
 * The notes the asking program is told with Desktop's answer to its `start_session` call (32-pipe-seats.md section
 * 2.1): what the new session started on, or plainly why it is not on what was asked, and what a proposal's card will
 * do with it.
 */

const TWO_RIVALS = 2;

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

test("a note for a session whose launcher has not said what it started on says it is not confirmed on what was asked", () => {
  const note = startNoteOf({ model: OPUS, effort: "high" }, { claim: undefined });

  expect(note).toContain("has not said what it started on yet");
  expect(note).toContain("not confirmed");
  expect(note).toContain(`"${OPUS}" at high effort`);
  expect(note).toContain("get_session");
});

test("a note for a session whose first launch is over with no claim says it was left on what Desktop chose", () => {
  const note = startNoteOf({ model: OPUS, effort: "high" }, { claim: undefined, hasStarted: true });

  expect(note).toContain("left on what Desktop chose");
  expect(note).toContain(`not "${OPUS}" at high effort`);
  expect(note).toContain("had started before");
  expect(note).not.toContain("not confirmed");
});

test("a note for a session that started before it could be told names what it started on, when its launcher said", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: undefined, hasStarted: true, ranOn: { model: FABLE, effort: "high" } },
  );

  expect(note).toContain(`left on what Desktop chose ("${FABLE}" at high effort), not "${OPUS}"`);
});

test("a note for what could not be left for the new session says so, and where to see what it runs on", () => {
  const note = unkeptNoteOf({ model: OPUS, effort: "high" });

  expect(note).toContain(`"${OPUS}" at high effort could not be left for the new session`);
  expect(note).toContain("get_session shows what it runs on");
  expect(note.startsWith("[seatd-pipe: ")).toBe(true);
});

test("a claim outweighs the mark that the first launch is over", () => {
  const note = startNoteOf({ model: OPUS, effort: undefined }, { claim: claimWith(), hasStarted: true });

  expect(note).toContain("as asked");
  expect(note).not.toContain("left on what Desktop chose");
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
  expect(note).toContain("the most Desktop allows the model");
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

test("a claim outside bypass mode left on a wrong-case model is not told as asked", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: claimWith({ canApply: false, runsOn: "Claude-Opus-5-5", setModel: undefined }) },
  );

  expect(note).toContain("bypass permissions");
  expect(note).toContain('"Claude-Opus-5-5"');
  expect(note).toContain(`not "${OPUS}"`);
  expect(note).not.toContain("as asked");
});

test("a claim outside bypass mode left without the window asked is not told as asked", () => {
  const note = startNoteOf(
    { model: `${OPUS}[1m]`, effort: undefined },
    { claim: claimWith({ canApply: false, runsOn: OPUS, setModel: undefined }) },
  );

  expect(note).toContain("bypass permissions");
  expect(note).toContain(`not "${OPUS}[1m]"`);
  expect(note).not.toContain("as asked");
});

test("a claim outside bypass mode left on a different window names the window it runs on", () => {
  const note = startNoteOf(
    { model: `${OPUS}[200k]`, effort: undefined },
    { claim: claimWith({ canApply: false, runsOn: OPUS, runsWindow: "[1m]", setModel: undefined }) },
  );

  expect(note).toContain("bypass permissions");
  expect(note).toContain(`"${OPUS}[1m]"`);
  expect(note).toContain(`not "${OPUS}[200k]"`);
  expect(note).not.toContain("as asked");
});

test("a claim for a card whose context window was kept says the card rule, not that the launcher could not put the model", () => {
  const note = startNoteOf(
    { model: `${OPUS}[1m]`, effort: undefined },
    { claim: claimWith({ runsOn: OPUS, setModel: undefined }), isFromCard: true },
  );

  expect(note).toContain(`runs on "${OPUS}"`);
  expect(note).toContain(`not "${OPUS}[1m]"`);
  expect(note).toContain("a card's session keeps the context window Desktop launched it with");
  expect(note).not.toContain("could not put that model");
});

test("a note for a claim on another model says which model the session runs on and that the launcher could not change it", () => {
  const note = startNoteOf(
    { model: OPUS, effort: undefined },
    { claim: claimWith({ runsOn: FABLE, setModel: undefined }) },
  );

  expect(note).toContain(`runs on "${FABLE}"`);
  expect(note).toContain(`not "${OPUS}"`);
  expect(note).toContain("could not put that model on its launch");
  expect(note).not.toContain("bypass permissions");
  expect(note).not.toContain("as asked");
});

test("a note for a claim with no model says the session runs on Desktop's default", () => {
  const note = startNoteOf({ model: OPUS, effort: undefined }, { claim: claimWith({ runsOn: undefined }) });

  expect(note).toContain(`runs on "Desktop's default"`);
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

test("a note is one sentence in square brackets, so a program reads it as the launcher's and not Desktop's", () => {
  const notes = [
    startNoteOf({ model: OPUS, effort: undefined }, { claim: undefined }),
    startNoteOf({ model: OPUS, effort: undefined }, { claim: claimWith() }),
    cardNoteOf({ model: OPUS, effort: undefined }, { canApply: true, isKept: true, rivals: 0 }),
  ];

  for (const note of notes) {
    expect(note.startsWith("[seatd-pipe: ")).toBe(true);
    expect(note.endsWith("]")).toBe(true);
  }
});

test("a card's note says a session not in bypass mode starts on what the card shows, and the user may pick on it", () => {
  const note = cardNoteOf({ model: OPUS, effort: "high" }, { canApply: false, isKept: true, rivals: 0 });

  expect(note).toContain("bypass permissions");
  expect(note).toContain(`"${OPUS}" at high effort`);
  expect(note).toContain("pick the model on the card");
});

test("a card's note says when what was asked could not be kept for the card's session", () => {
  const note = cardNoteOf({ model: OPUS, effort: undefined }, { canApply: true, isKept: false, rivals: 0 });

  expect(note).toContain("could not be kept");
  expect(note).toContain(`"${OPUS}"`);
  expect(note).not.toContain("bypass permissions");
});

test("a card's note says neither session is put on what was asked when another waiting card shares its title", () => {
  const note = cardNoteOf(
    { model: OPUS, effort: undefined },
    { canApply: true, isKept: true, rivals: TWO_RIVALS },
  );

  expect(note).toContain("another waiting card has this title");
  expect(note).toContain("neither session will be put on what was asked");
  expect(note).toContain("under a title of its own");
});

test("a card's note says its session starts on what was asked when the card is started, unless the user picks another", () => {
  const note = cardNoteOf({ model: OPUS, effort: undefined }, { canApply: true, isKept: true, rivals: 0 });

  expect(note).toContain(`the card may not show "${OPUS}"`);
  expect(note).toContain("its session starts on that when the card is started");
  expect(note).toContain("when the user picks another model there");
});
