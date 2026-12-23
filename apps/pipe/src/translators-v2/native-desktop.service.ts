import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { isOwnFrame } from "../pipe/pipe-open-turn.policy.ts";
import { desktopTextOf } from "./desktop-translator.policy.ts";
import { passthroughTranslator } from "./passthrough-translator.service.ts";
import type { PipeTranslator, TranslatorSessionContext } from "./pipe-translator.port.ts";
import { buildTranslatorAction, parseWireLine } from "./translator-wire.policy.ts";

/*
 * When the program already speaks the client's protocol, translate the intent but never reconstruct the wire.
 * The command goes to the adapter; the original bytes, including pictures, extension fields, and partial lines,
 * are the physical form of that command. A large message must not require an equally large action receipt.
 */
const MAX_RECORDED_CHARS = 32_768;

function nativeMessage(
  line: string,
  frame = parseWireLine(line),
): { id: string; payload: JsonObject } | undefined {
  if (
    frame?.type !== "user" ||
    frame.isReplay === true ||
    !isOwnFrame(frame) ||
    !isName(frame.uuid) ||
    !isObject(frame.message)
  ) {
    return undefined;
  }
  const text = desktopTextOf(frame.message.content);
  if (line.length > MAX_RECORDED_CHARS) {
    return { id: frame.uuid, payload: { text: text.slice(0, MAX_RECORDED_CHARS), isClipped: true } };
  }
  return { id: frame.uuid, payload: { text, wire: line } };
}

function nativeDesktop(control: (frame: Fields) => void): PipeTranslator {
  return passthroughTranslator({
    onControlLine(line: string, context: TranslatorSessionContext): TranslatorOutput | undefined {
      const frame = parseWireLine(line);
      if (frame === undefined || frame.isReplay === true || !isOwnFrame(frame)) {
        return undefined;
      }
      const message = nativeMessage(line, frame);
      if (message === undefined) {
        control(frame);
        return undefined;
      }
      const action = buildTranslatorAction({
        actor: context.actor,
        source: context.source,
        generation: context.generation,
        name: "input",
        ...message,
      });
      return { frames: [], actions: [action] };
    },
  });
}

export { nativeDesktop, nativeMessage };
