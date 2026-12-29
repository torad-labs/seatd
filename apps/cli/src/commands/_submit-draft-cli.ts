import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { runCli } from "./_pipe-control-cli.ts";

/*
 * `seatd submit-draft` run as a caller runs it, against a real client over a real unix socket, the daemon a stand-in
 * that answers the handshake and `submitDraft` with the reply a test gives, recording what it was asked.
 */

/** A draft id as a look gives it: 16 lowercase hex digits. */
const ID_DIGITS = 16;
/** A draft's text and id. */
const SEEN: { readonly id: string; readonly text: string } = {
  id: "a".repeat(ID_DIGITS),
  text: "fix the tests",
};
/** That draft as the daemon's reply carries it, from a box not scrolled past the draft's start. */
const WIRE_SEEN: JsonObject = { ...SEEN, scrolledPastStart: false };

function runSubmitDraft(
  words: readonly string[],
  daemon: { readonly reply: JsonValue; readonly capabilities?: readonly string[] },
): ReturnType<typeof runCli> {
  return runCli(["submit-draft", ...words], {
    verb: "submitDraft",
    reply: daemon.reply,
    capabilities: daemon.capabilities ?? ["submit-draft"],
  });
}

function answered(outcome: string, enterPresses: number, draft?: JsonObject): JsonValue {
  if (draft === undefined) {
    return { ok: true, result: { outcome, enterPresses, screenHash: "1f" } };
  }
  return { ok: true, result: { outcome, enterPresses, screenHash: "1f", draft } };
}

export { answered, ID_DIGITS, runSubmitDraft, SEEN, WIRE_SEEN };
