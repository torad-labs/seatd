import { expect, test } from "bun:test";
import { SEND_NOW_ORDERING_FLAGS, SEND_NOW_ORDERINGS } from "./_acp-send-now-orderings.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";

/*
 * Send now's answer and what it did, read from the person's side, in orderings where the answer once disagreed with
 * the effect (`_acp-send-now-orderings.ts`).
 */

test("Send now's response agrees with the delivery order and stops, without breaking the session contract", async () => {
  for (const ordering of SEND_NOW_ORDERINGS) {
    const run = await runModel(ordering.ops, SEND_NOW_ORDERING_FLAGS);
    expect(ordering.seen(run.trace), ordering.name).toEqual(ordering.expected);
    expect(unexcused(run), ordering.name).toEqual([]);
  }
});
