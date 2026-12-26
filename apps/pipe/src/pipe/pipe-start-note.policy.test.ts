import { expect, test } from "bun:test";
import { ASKER, CHILD, FABLE, NEON, NOW_MS, OPUS } from "./_pipe-start-scene.ts";
import { CLAIM_TTL_MS, type StartClaim } from "./pipe-start-intent.policy.ts";
import { cardNoteOf, startNoteOf } from "./pipe-start-note.policy.ts";

/*
 * The notes the asking program is told with Desktop's answer to its `start_session` call (32-pipe-seats.md section
 * 2.1): what the new session started on, or plainly why it is not on what was asked, and what a proposal's card will
 * do with it.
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
    expiresAtMs: NOW_MS + CLAIM_TTL_MS,
    ...more,
  };
}

test("a missing claim is pending until the first-launch mark, then reports Desktop's choice", () => {
  const asked = { model: OPUS, effort: "high" };
  const pending = startNoteOf(asked, { claim: undefined });
  expect(pending).toContain("has not said what it started on yet");
  expect(pending).toContain("not confirmed");
  expect(pending).toContain(`"${OPUS}" at high effort`);
  expect(pending).toContain("get_session");

  const started = { claim: undefined, hasStarted: true, canApply: true };
  const note = startNoteOf(asked, started);
  expect(note).toContain("started on what Desktop chose");
  expect(note).toContain(`not "${OPUS}" at high effort`);
  expect(note).toContain("had started before");
  expect(note).not.toContain("not confirmed");
  const named = startNoteOf(asked, { ...started, ranOn: { model: FABLE, effort: "high" } });
  expect(named).toContain(`started on what Desktop chose ("${FABLE}" at high effort), not "${OPUS}"`);
  expect(named).toContain(`It moves to "${OPUS}" by itself once its first turn is over`);
  const window = startNoteOf(
    { model: `${OPUS}[1m]`, effort: undefined },
    { ...started, ranOn: { model: OPUS, effort: "high" } },
  );
  expect(window).toContain("keeps the context window Desktop launched it with");
  const unauthorized = startNoteOf(asked, { ...started, canApply: false });
  expect(unauthorized).toContain("not in bypass permissions mode");
  expect(unauthorized).not.toContain("by itself");
});

test("confirmed claims name just what was asked, even across dates or after the start mark", () => {
  for (const [model, effort, claim, words] of [
    [OPUS, undefined, claimWith(), `"${OPUS}"`],
    // A launch outside bypass mode that already ran on what was asked needed nothing applied.
    [OPUS, undefined, claimWith({ canApply: false, setModel: undefined }), `"${OPUS}"`],
    ["claude-opus-5-5-20261101", undefined, claimWith(), '"claude-opus-5-5-20261101"'],
    [NEON, "high", claimWith({ runsOn: NEON, setModel: NEON }), `"${NEON}" at high effort`],
    [undefined, "low", claimWith({ runsAt: "low" }), "low effort"],
  ] as const) {
    const note = startNoteOf({ model, effort }, { claim, hasStarted: true });
    expect(note, words).toBe(
      `[seatd-pipe: the new session started on ${words} before its first turn, as asked.]`,
    );
  }
});

test("a capped claim distinguishes the actual effort, even a default, from the requested level", () => {
  for (const runsAt of ["high", undefined]) {
    const claim = claimWith({ runsOn: NEON, setModel: NEON, setEffort: runsAt, runsAt });
    const note = startNoteOf({ model: NEON, effort: "max" }, { claim });
    const shown = runsAt ?? "Desktop's default";
    expect(note, shown).toContain(`"${NEON}"`);
    expect(note, shown).toContain(`at ${shown} effort, not max`);
    expect(note, shown).toContain("the most Desktop allows the model");
    expect(note, shown).not.toContain("as asked");
  }
});

test("outside bypass, any mismatch names both what was run and what was refused", () => {
  for (const [model, effort, runsOn, runsWindow, shown] of [
    [OPUS, undefined, FABLE, undefined, FABLE],
    [OPUS, "max", OPUS, undefined, OPUS],
    [OPUS, undefined, "Claude-Opus-5-5", undefined, "Claude-Opus-5-5"],
    [`${OPUS}[1m]`, undefined, OPUS, undefined, OPUS],
    [`${OPUS}[200k]`, undefined, OPUS, "[1m]", `${OPUS}[1m]`],
  ] as const) {
    const claim = claimWith({ canApply: false, setModel: undefined, runsOn, runsWindow });
    const note = startNoteOf({ model, effort }, { claim });
    let refused = `"${model}"`;
    if (effort !== undefined) {
      refused += ` at ${effort} effort`;
    }
    const context = `${shown} instead of ${refused}`;
    expect(note, context).toContain("bypass permissions");
    expect(note, context).toContain(`"${shown}"`);
    expect(note, context).toContain(`not ${refused}`);
    expect(note, context).not.toContain("as asked");
  }
});

test("a failed model change names what actually runs, including Desktop's default", () => {
  for (const runsOn of [FABLE, undefined]) {
    const claim = claimWith({ runsOn, setModel: undefined });
    const note = startNoteOf({ model: OPUS, effort: undefined }, { claim });
    const shown = runsOn ?? "Desktop's default";
    expect(note, shown).toContain(`runs on "${shown}", not "${OPUS}"`);
    expect(note, shown).toContain("could not put that model on its launch");
    expect(note, shown).not.toContain("bypass permissions");
    expect(note, shown).not.toContain("as asked");
  }
});

test("a recording failure is reported alongside, not instead of, the actual launch outcome", () => {
  for (const [effort, unrecorded, outcome] of [
    [undefined, "Unknown model", "as asked"],
    ["max", "No such session", "not max"],
  ] as const) {
    const note = startNoteOf({ model: OPUS, effort }, { claim: claimWith(), unrecorded });
    expect(note, unrecorded).toContain(outcome);
    expect(note, unrecorded).toContain(`Desktop's own record of it was not updated (${unrecorded})`);
    expect(note, unrecorded).toContain("get_session");
  }
});

test("a note is one sentence in square brackets, so a program reads it as the launcher's and not Desktop's", () => {
  const notes = [
    startNoteOf({ model: OPUS, effort: undefined }, { claim: undefined }),
    startNoteOf({ model: OPUS, effort: undefined }, { claim: claimWith() }),
    cardNoteOf({ model: OPUS, effort: undefined }, { canApply: true, isKept: true, rivals: 0 }),
  ];

  for (const note of notes) {
    expect(note.startsWith("[seatd-pipe: "), note).toBe(true);
    expect(note.endsWith("]"), note).toBe(true);
  }
});
test("a card can promise a selection only when authorized, retained and unambiguous", () => {
  const asked = { model: OPUS, effort: "high" };
  const kept = { canApply: true, isKept: true, rivals: 0 };
  const authorized = cardNoteOf(asked, kept);
  expect(authorized).toContain(`the card may not show "${OPUS}"`);
  expect(authorized).toContain("its session starts on that when the card is started");
  expect(authorized).toContain("when the user picks another model there");
  const manual = cardNoteOf(asked, { ...kept, canApply: false });
  expect(manual).toContain("bypass permissions");
  expect(manual).toContain(`"${OPUS}" at high effort`);
  expect(manual).toContain("pick the model on the card");
  const lost = cardNoteOf(asked, { ...kept, isKept: false });
  expect(lost).toContain("could not be kept");
  expect(lost).toContain(`"${OPUS}"`);
  expect(lost).not.toContain("bypass permissions");
  const shared = cardNoteOf(asked, { ...kept, rivals: 1 });
  expect(shared).toContain("another waiting card has this title");
  expect(shared).toContain("neither session will be put on what was asked");
  expect(shared).toContain("under a title of its own");
});

test("a card retains Desktop's context window without misreporting a launcher failure", () => {
  const claim = claimWith({ runsOn: OPUS, setModel: undefined });
  const note = startNoteOf({ model: `${OPUS}[1m]`, effort: undefined }, { claim, isFromCard: true });
  expect(note).toContain(`runs on "${OPUS}"`);
  expect(note).toContain(`not "${OPUS}[1m]"`);
  expect(note).toContain("a card's session keeps the context window Desktop launched it with");
  expect(note).not.toContain("could not put that model");
});
