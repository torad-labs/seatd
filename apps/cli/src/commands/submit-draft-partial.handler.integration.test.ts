import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { answered, ID_DIGITS, runSubmitDraft, SEEN, WIRE_SEEN } from "./_submit-draft-cli.ts";

/*
 * `seatd submit-draft` says the one way seatd can tell a box hides text: a box scrolled past its draft's start shows
 * only its last rows, and the id covers only those. A person is told so in plain words and a script reads
 * `scrolledPastStart: true`. A box not scrolled past its start is told as only that, since rows a box hides below
 * what it shows are not read either. An older daemon that does not say is told as not known. The press stays allowed.
 */

const SCROLLED: JsonObject = { ...SEEN, scrolledPastStart: true };
const ONLY_ROWS_SHOWN = "only the rows shown were read";
/** Words that would claim the draft was read in full, which seatd cannot know. */
const CLAIMS_ALL = /\bwhole\b|\byes\b/u;

test("a scrolled look covers only visible rows and a later press must still match those rows", async () => {
  const ran = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, SCROLLED) });
  expect(ran.code).toBe(EXIT_CODE.ok);
  const receipt = JSON.parse(ran.out.join(""));
  expect(receipt).toMatchObject({
    ok: true,
    result: { outcome: "draft", draft: SCROLLED },
  });
  const human = await runSubmitDraft(["agent"], { reply: answered("draft", 0, SCROLLED) });
  const out = human.out.join("\n");
  expect(human.code).toBe(EXIT_CODE.ok);
  expect(out).toContain(ONLY_ROWS_SHOWN);
  expect(out).toContain("the id covers only those rows");
  expect(out).toContain("seatd cannot see the rest");
  expect(out).toContain(`seatd submit-draft agent --draft ${SEEN.id}`);
  const id: string = receipt.result.draft.id;
  const press = await runSubmitDraft(["agent", "--draft", id], { reply: answered("submitted", 1) });
  expect(press.code).toBe(EXIT_CODE.ok);
  expect(press.asked).toEqual([{ verb: "submitDraft", args: { seat: "agent", draft: SEEN.id } }]);
  const now: JsonObject = { id: "b".repeat(ID_DIGITS), text: "and then the docs", scrolledPastStart: true };
  const changed = await runSubmitDraft(["agent", "--draft", id], {
    reply: answered("draftChanged", 0, now),
  });
  const json = await runSubmitDraft(["agent", "--draft", id, "--json"], {
    reply: answered("draftChanged", 0, now),
  });
  expect(changed.code).toBe(EXIT_CODE.deliveryFailed);
  expect(changed.err.join("\n")).toContain(ONLY_ROWS_SHOWN);
  expect(JSON.parse(json.out.join(""))).toMatchObject({ error: "DRAFT_CHANGED", result: { draft: now } });
});

test("a negative or absent scroll flag is preserved but never presented as proof of a complete draft", async () => {
  const unsaid = { id: SEEN.id, text: SEEN.text };
  for (const [draft, description] of [
    [WIRE_SEEN, "the box is not scrolled past the draft's start"],
    [unsaid, "not known: this daemon does not say whether the box is scrolled past the draft's start"],
  ] as const) {
    const reply = answered("draft", 0, draft);
    const human = await runSubmitDraft(["agent"], { reply });
    const json = await runSubmitDraft(["agent", "--json"], { reply });
    const out = human.out.join("\n");
    expect(out, description).not.toContain(ONLY_ROWS_SHOWN);
    expect(out, description).toContain(description);
    expect(out, description).not.toMatch(CLAIMS_ALL);
    expect(JSON.parse(json.out.join("")).result.draft, description).toEqual(draft);
  }
});
