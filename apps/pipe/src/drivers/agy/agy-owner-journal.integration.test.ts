import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { a } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { type Exchange, exchange, flush, interrupt, responses, stop } from "./_owner-exchanges.adapter.ts";

function acknowledgment(s: Exchange, operation: string): { phase: string; details: JsonRecord } {
  const rows = s.db
    .query<{ phase: string; details: string }, [string]>(
      "SELECT phase, data AS details FROM exchange WHERE direction='to-translator' AND operation='ack' " +
        "AND correlation IN (SELECT correlation FROM exchange WHERE operation=? AND phase='attempt')",
    )
    .all(operation);
  const [row] = rows;
  if (!row || rows.length !== 1) {
    throw new Error(`Expected one correlated acknowledgment for ${operation}, saw ${rows.length}`);
  }
  return { phase: row.phase, details: JSON.parse(row.details) };
}

for (const { reason, outcome } of [
  { reason: "USER_CANCELED", outcome: { interrupted: true } },
  { reason: "TERMINAL_CUSTOM_HOOK", outcome: { stopped: true, reason: "terminal_custom_hook" } },
]) {
  test(`[ELI-10] journal preserves the verified ${reason} outcome and unserved interrupt options`, () =>
    exchange(async (s) => {
      const invocation = s.hook({ hookEventName: "PreInvocation", stepIdx: 1 });
      const options = [wireNames.cancelQueued, wireNames.cancelLoopWakeups];
      expect(
        await s.control({
          ...interrupt,
          payload: { [wireNames.cancelQueued]: true, [wireNames.cancelLoopWakeups]: true },
        }),
      ).toBe("transferring");
      expect(invocation).toEqual([{ terminationBehavior: "terminate" }]);
      expect(responses(s, interrupt.id)).toEqual([]);
      s.hook({ ...stop, stepIdx: 2, terminationReason: reason });
      const facts = { ...outcome, [wireNames.seatdUnavailable]: options };
      expect(responses(s, interrupt.id)).toMatchObject([{ subtype: "success", response: facts }]);
      expect(acknowledgment(s, "interrupt")).toMatchObject({ phase: "outcome", details: facts });
    }));
}

test("[ELI-10] the journal distinguishes an EOF request from a verified program exit", () =>
  exchange(async (s) => {
    expect(
      await s.control({
        type: "control_request",
        name: "end_session",
        id: "close",
        payload: { reason: "host_closing" },
      }),
    ).toBe("requested");
    expect(s.writes).toEqual(["\x04\x04"]);
    expect(responses(s, "close")).toMatchObject([{ response: { requested: true } }]);
    expect(acknowledgment(s, "close")).toMatchObject({ phase: "observation", details: { requested: true } });
  }));

test("[ELI-10] prompt review links to the initiating input by alias, with raw IDs and prompt redacted", () =>
  exchange(async (s) => {
    const prompt = "private fixture prompt";
    const callback = "private-callback";
    s.wall.routes.configure({ prompts: [callback], instructions: "", reviews: [], omitted: [] });
    expect(await s.bound.read(encodeDesktop(user(a, prompt)))).toBe("transferring");
    await flush();
    const frame = s.frames.at(-1);
    expect(frame).toMatchObject({
      type: "control_request",
      request: { subtype: "hook_callback", [wireNames.callbackId]: callback, input: { prompt } },
    });
    const request = String(frame?.request_id);
    expect(await s.reply(request, { decision: "block" })).toBe("answered");
    await flush();
    const rows = s.db
      .query<{ operation: string; phase: string; correlation: string; details: string }, []>(
        "SELECT operation, phase, correlation, data AS details FROM exchange ORDER BY seq",
      )
      .all();
    const submitted = rows.find((r) => r.operation === "submit" && r.phase === "attempt");
    const review = rows.find((r) => r.operation === "promptReview");
    expect(submitted?.correlation).toBeTruthy();
    expect(review?.correlation).toBeTruthy();
    expect(rows.find((r) => r.operation === "hostReply")?.correlation).toBe(review?.correlation);
    for (const raw of [a, request, prompt, callback]) {
      expect(JSON.stringify(rows)).not.toContain(raw);
    }
    expect(review?.details).toContain(String(submitted?.correlation));
  }));
