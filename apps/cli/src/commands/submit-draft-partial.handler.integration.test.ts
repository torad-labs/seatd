import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { answered, ID_DIGITS, runSubmitDraft, SEEN, WIRE_SEEN } from "./_submit-draft-cli.ts";

/*
 * `seatd submit-draft` when the daemon read only part of the draft: a box scrolled past its text's start shows only
 * its last rows, and the id covers only those. A person is told so in plain words and a script reads `whole: false`;
 * a reply from an older daemon that does not say is told as not known, never as whole. The press stays allowed.
 */

const PARTIAL: JsonObject = { ...SEEN, whole: false };
const ONLY_ROWS_SHOWN = "only the rows shown were read";

describe("seatd submit-draft <seat> on a box that shows only part of its draft", () => {
  test("--json carries whole: false beside the text and id", async () => {
    const ran = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, PARTIAL) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      ok: true,
      result: { outcome: "draft", draft: PARTIAL },
    });
  });

  test("a person reads that only the rows shown were read, the id covers only them, and the rest is unseen", async () => {
    const ran = await runSubmitDraft(["agent"], { reply: answered("draft", 0, PARTIAL) });
    const out = ran.out.join("\n");
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(out).toContain(ONLY_ROWS_SHOWN);
    expect(out).toContain("the id covers only those rows");
    expect(out).toContain("seatd cannot see the rest");
    expect(out).toContain(`seatd submit-draft agent --draft ${SEEN.id}`);
  });

  test("a whole draft says nothing of the kind", async () => {
    const ran = await runSubmitDraft(["agent"], { reply: answered("draft", 0, WIRE_SEEN) });
    expect(ran.out.join("\n")).not.toContain(ONLY_ROWS_SHOWN);
  });

  test("an older daemon's draft, which does not say, is told as not known rather than whole", async () => {
    const unsaid = { id: SEEN.id, text: SEEN.text };
    const human = await runSubmitDraft(["agent"], { reply: answered("draft", 0, unsaid) });
    const json = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, unsaid) });
    expect(human.out.join("\n")).toContain("this daemon does not say whether that is the whole draft");
    expect(JSON.parse(json.out.join("")).result.draft).toEqual(unsaid);
  });

  test("a changed draft in such a box exits 5 as DRAFT_CHANGED and says the new text is only the rows shown", async () => {
    const now: JsonObject = { id: "b".repeat(ID_DIGITS), text: "and then the docs", whole: false };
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
