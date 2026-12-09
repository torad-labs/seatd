import { describe, expect, test } from "bun:test";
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

describe("seatd submit-draft <seat> on a box scrolled past its draft's start", () => {
  test("--json carries scrolledPastStart: true beside the text and id", async () => {
    const ran = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, SCROLLED) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      ok: true,
      result: { outcome: "draft", draft: SCROLLED },
    });
  });

  test("a person reads that only the rows shown were read, the id covers only them, and the rest is unseen", async () => {
    const ran = await runSubmitDraft(["agent"], { reply: answered("draft", 0, SCROLLED) });
    const out = ran.out.join("\n");
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(out).toContain(ONLY_ROWS_SHOWN);
    expect(out).toContain("the id covers only those rows");
    expect(out).toContain("seatd cannot see the rest");
    expect(out).toContain(`seatd submit-draft agent --draft ${SEEN.id}`);
  });

  test("a changed draft in such a box exits 5 as DRAFT_CHANGED and says the new text is only the rows shown", async () => {
    const now: JsonObject = { id: "b".repeat(ID_DIGITS), text: "and then the docs", scrolledPastStart: true };
    const human = await runSubmitDraft(["agent", "--draft", SEEN.id], {
      reply: answered("draftChanged", 0, now),
    });
    const json = await runSubmitDraft(["agent", "--draft", SEEN.id, "--json"], {
      reply: answered("draftChanged", 0, now),
    });
    expect(human.code).toBe(EXIT_CODE.deliveryFailed);
    expect(human.err.join("\n")).toContain(ONLY_ROWS_SHOWN);
    expect(JSON.parse(json.out.join(""))).toMatchObject({ error: "DRAFT_CHANGED", result: { draft: now } });
  });

  test("the press on the rows shown is still sent: the caller chooses it knowing", async () => {
    const ran = await runSubmitDraft(["agent", "--draft", SEEN.id], { reply: answered("submitted", 1) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(ran.asked).toEqual([{ verb: "submitDraft", args: { seat: "agent", draft: SEEN.id } }]);
  });
});

describe("seatd submit-draft <seat> on a box not scrolled past its start, or from a daemon that does not say", () => {
  test("a box not scrolled past its start is told as only that, with rows hidden below it unread", async () => {
    const human = await runSubmitDraft(["agent"], { reply: answered("draft", 0, WIRE_SEEN) });
    const json = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, WIRE_SEEN) });
    const out = human.out.join("\n");
    expect(out).not.toContain(ONLY_ROWS_SHOWN);
    expect(out).toContain("the box is not scrolled past the draft's start");
    expect(out).toContain("rows a box hides below what it shows, if any, are not read either");
    expect(out).not.toMatch(CLAIMS_ALL);
    expect(JSON.parse(json.out.join("")).result.draft).toEqual(WIRE_SEEN);
  });

  test("an older daemon's draft, which does not say, is told as not known", async () => {
    const unsaid = { id: SEEN.id, text: SEEN.text };
    const human = await runSubmitDraft(["agent"], { reply: answered("draft", 0, unsaid) });
    const json = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, unsaid) });
    const out = human.out.join("\n");
    expect(out).toContain(
      "not known: this daemon does not say whether the box is scrolled past the draft's start",
    );
    expect(out).not.toMatch(CLAIMS_ALL);
    expect(JSON.parse(json.out.join("")).result.draft).toEqual(unsaid);
  });
});
