import { expect, test } from "bun:test";
import { SEND_NOW_ORDERING_FLAGS, SEND_NOW_ORDERINGS } from "./_acp-send-now-orderings.ts";
import { runModel } from "./_acp-session-model-exceptions.ts";

/*
 * Send now's answer and what it did, read from the person's side, in orderings where the answer once disagreed with
 * the effect (`_acp-send-now-orderings.ts`).
 */

test.each(SEND_NOW_ORDERINGS.map((ordering) => [ordering.name, ordering] as const))(
  "%s",
  async (_name, ordering) => {
    const { trace } = await runModel(ordering.ops, SEND_NOW_ORDERING_FLAGS);
    expect(ordering.seen(trace)).toEqual(ordering.expected);
  },
);
