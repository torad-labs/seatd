import { expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-result-rows.ts";
import { readSubscribeAck } from "./verb-results-streams.ts";
import { VERB_TABLE } from "./verbs.ts";

const target = "builder-a";

test("a null viewport requests raw output; any other supplied viewport reaches grid validation", () => {
  const read = VERB_TABLE.attach.parseArguments;
  const seat = target;
  expect<unknown>(read({ seat, viewport: null })).toEqual(
    accepts({ seat, viewport: undefined, shouldRestoreInputModes: false }),
  );
  expect<unknown>(read({ seat, viewport: 7 })).toEqual(
    accepts({
      seat,
      viewport: { cols: undefined, rows: undefined },
      shouldRestoreInputModes: false,
    }),
  );
  expect<unknown>(read({ seat, viewport: { cols: 80 }, inputModes: true })).toEqual(
    accepts({
      seat,
      viewport: { cols: 80, rows: undefined },
      shouldRestoreInputModes: true,
    }),
  );
});

test("both viewing verbs require a boolean inputModes after the seat is validated", () => {
  for (const verb of ["attach", "watch"] as const) {
    const read = VERB_TABLE[verb].parseArguments;
    for (const inputModes of [null, "true"]) {
      expect<unknown>(read({ seat: target, inputModes })).toEqual(
        refusal(`${verb} inputModes must be a boolean`),
      );
      expect<unknown>(read({ seat: 7, inputModes })).toEqual(refusal(`${verb} requires seat arg`));
    }
  }
});

test("subscribe distinguishes omitted and malformed exitDetail; only true opts in", () => {
  const read = VERB_TABLE.subscribe.parseArguments;
  const seat = target;
  expect<unknown>(read({ seat })).toEqual(accepts({ seat, isExitDetailed: false }));
  for (const exitDetail of [false, true]) {
    expect<unknown>(read({ seat, exitDetail })).toEqual(accepts({ seat, isExitDetailed: exitDetail }));
  }
  for (const exitDetail of [null, "true"]) {
    expect<unknown>(read({ exitDetail })).toEqual(refusal("subscribe requires seat arg"));
    expect<unknown>(read({ seat, exitDetail })).toEqual(refusal("subscribe exitDetail must be a boolean"));
  }
  expect<unknown>(read({ seat, events: ["exited", "idle", "silent", "resumed"] })).toEqual(
    accepts({ seat, isExitDetailed: false, events: ["exited", "idle", "silent", "resumed"] }),
  );
  for (const invalid of [[], "exit", ["exit", "exit"], ["unknown-kind"], [false]] as const) {
    expect(read({ seat, events: invalid }).ok, JSON.stringify(invalid)).toBe(false);
  }
  expect<unknown>(readSubscribeAck({ subscribed: true, seat })).toEqual(
    accepts({ isSubscribed: true, seat }),
  );
  expect<unknown>(readSubscribeAck({ subscribed: true, seat, events: ["exited", "idle"] })).toEqual(
    accepts({ isSubscribed: true, seat, events: ["exited", "idle"] }),
  );
  expect(readSubscribeAck({ subscribed: true, seat, events: ["bogus"] }).ok).toBe(false);
});

test("a mint request names the seat, never a caller-chosen principal", () => {
  expect<unknown>(
    VERB_TABLE.attach_token_mint.parseArguments({ seat: "builder-a", principal: "other" }),
  ).toEqual(accepts({ seat: "builder-a" }));
});

test("list ignores even a supplied seat filter", () => {
  expect<unknown>(VERB_TABLE.list.parseArguments({ seat: target })).toEqual(accepts({}));
});

test("message text and deduplication key pass through together without coercion", () => {
  const read = VERB_TABLE.sendMessage.parseArguments;
  const message = { seat: target, text: "line one\n  line two", idempotencyKey: "k-1" };
  expect<unknown>(read(message)).toEqual(accepts(message));
  expect<unknown>(read({ ...message, idempotencyKey: 1 })).toEqual(
    refusal("idempotencyKey must be a string"),
  );
});

test("delivery status requires a string message id", () => {
  expect<unknown>(VERB_TABLE.deliveryStatus.parseArguments({ messageId: 7 })).toEqual(
    refusal("missing messageId"),
  );
});
