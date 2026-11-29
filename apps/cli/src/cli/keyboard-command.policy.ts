import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";
import { keyBytes } from "./key-names.policy.ts";
import { type MessageText, messageTextOf } from "./message-text.policy.ts";

const UNKNOWN_KEY_HINT = "use a character, a name like Enter, Escape or Up, or C-x";

/** `sendKey <seat> <key>`: one key, which `sendKey` follows with Enter. */
function buildKey(tokens: CommandTokens): Result<KeyboardCommand, string> {
  const key = operandAt(tokens, 1);
  if (keyBytes(key) === undefined) {
    return err(`unknown key ${key}; ${UNKNOWN_KEY_HINT}`);
  }
  return ok({ name: "sendKey", seat: operandAt(tokens, 0), key });
}

/** `sendKeys <seat> <key...>`: every key a key name, in order, and no Enter added. */
function buildKeys(tokens: CommandTokens): Result<KeyboardCommand, string> {
  const keys = tokens.operands.slice(1);
  if (keys.length === 0) {
    return err("missing <key>");
  }
  const unknown = keys.find((key) => keyBytes(key) === undefined);
  if (unknown !== undefined) {
    return err(`unknown key ${unknown}; ${UNKNOWN_KEY_HINT}`);
  }
  return ok({ name: "sendKeys", seat: operandAt(tokens, 0), keys });
}

/** The commands that type into a seat's terminal as a keyboard would, with nothing queued. */
export type KeyboardCommand =
  | { readonly name: "sendKey"; readonly seat: string; readonly key: string }
  | { readonly name: "sendKeys"; readonly seat: string; readonly keys: readonly string[] }
  | {
      readonly name: "type";
      readonly seat: string;
      readonly text: MessageText;
      readonly isPaste: boolean;
      readonly isEnter: boolean;
    };

export function buildKeyboardCommand(
  name: KeyboardCommand["name"],
  tokens: CommandTokens,
): Result<KeyboardCommand, string> {
  if (name === "sendKey") {
    return buildKey(tokens);
  }
  if (name === "sendKeys") {
    return buildKeys(tokens);
  }
  return ok({
    name,
    seat: operandAt(tokens, 0),
    text: messageTextOf(tokens),
    isPaste: tokens.switches.has("--paste"),
    isEnter: tokens.switches.has("--enter"),
  });
}
