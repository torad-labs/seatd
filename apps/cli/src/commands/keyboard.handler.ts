import { hasPasteEndMarker } from "@seatd/protocol/paste-end-marker.policy";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { usageFailure } from "../cli/exit-codes.policy.ts";
import { keyBytes, keystrokesFor } from "../cli/key-names.policy.ts";
import { reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";
import type { Line } from "../style/rich-line.types.ts";
import { actionBlock, named } from "../views/action-view.policy.ts";

/** The key `interrupt` types, in the tmux spelling the fleet's interrupt sent into the pane. */
const INTERRUPT_KEY = "C-c";

/** The bracketed paste markers a terminal wraps a paste in (xterm's mode 2004). */
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

/** The byte the Enter key sends. */
const ENTER = "\r";

/**
 * Types a key's bytes into the seat through the existing `write` verb. A seat's terminal is a PTY, so the
 * key is the bytes a keyboard would send. Undefined bytes mean the name is no key, which is refused
 * before anything is typed. Nothing is queued or acknowledged.
 */
async function typeKey(
  input: {
    readonly seat: string;
    readonly key: string;
    readonly bytes: string | undefined;
    /** What the command's line says it did; by default, that it sent the key to the seat. */
    readonly done?: Line;
  },
  context: CommandContext,
): Promise<number> {
  const { seat, key, bytes } = input;
  const done = input.done ?? [`sent ${key} to `, named(seat)];
  if (bytes === undefined) {
    return reportFailure(context.report, { failure: usageFailure(`unknown key ${key}`) });
  }
  const outcome = await context.client.write({ seat, bytes });
  return reportOutcome(context.report, {
    outcome,
    view: () =>
      viewOf({ wire: { seat, key }, out: actionBlock({ look: context.report.looks.out, text: done }) }),
  });
}

/** The bytes of every named key in order, or undefined when any name is no key. */
function keysBytesOf(keys: readonly string[]): string | undefined {
  let bytes = "";
  for (const name of keys) {
    const typed = keyBytes(name);
    if (typed === undefined) {
      return undefined;
    }
    bytes += typed;
  }
  return bytes;
}

/** The words on the line, or standard input read to its end; undefined when that would wait on a person. */
async function sourceTextOf(
  command: CommandOf<"type">,
  context: CommandContext,
): Promise<string | undefined> {
  const source = command.text;
  if (source.kind === "words") {
    return source.text;
  }
  if (!source.isExplicit && context.environment.isStdinTty) {
    return undefined;
  }
  return await context.environment.readStdin();
}

/** The text `type` types, or why it types nothing. */
async function typedTextOf(
  command: CommandOf<"type">,
  context: CommandContext,
): Promise<{ readonly text: string } | { readonly failure: string }> {
  const text = await sourceTextOf(command, context);
  if (text === undefined) {
    return { failure: "no text: give the words, or pipe the text in" };
  }
  if (text === "") {
    return { failure: "the text is empty" };
  }
  if (command.isPaste && hasPasteEndMarker(text)) {
    return { failure: "the text holds the bracketed paste end marker, which would end the paste early" };
  }
  return { text };
}

/** What `type` writes: the text, wrapped in a bracketed paste when asked, and Enter after it when asked. */
function typedBytesOf(command: CommandOf<"type">, text: string): string {
  let bytes = text;
  if (command.isPaste) {
    bytes = `${PASTE_START}${bytes}${PASTE_END}`;
  }
  if (command.isEnter) {
    bytes = `${bytes}${ENTER}`;
  }
  return bytes;
}

/** `sendKey`: types one named key and then Enter, because the key answers a prompt. */
export function sendKeyCommand(command: CommandOf<"sendKey">, context: CommandContext): Promise<number> {
  return typeKey({ seat: command.seat, key: command.key, bytes: keystrokesFor(command.key) }, context);
}

/**
 * `sendKeys`: types each named key in order and nothing after them. A held prompt is dismissed with Escape
 * alone, a menu is walked with `Down Enter`, and neither wants the Enter `sendKey` adds.
 */
export function sendKeysCommand(command: CommandOf<"sendKeys">, context: CommandContext): Promise<number> {
  return typeKey(
    { seat: command.seat, key: command.keys.join(" "), bytes: keysBytesOf(command.keys) },
    context,
  );
}

/**
 * `type`: types the text into the seat at once through the `write` verb, as a keyboard would, with nothing
 * queued and no verdict. `--paste` wraps it in a bracketed paste, so a harness reads it as one paste and
 * not as keys; `--enter` presses Enter after it. `sendMessage` is the way to deliver a message to an agent:
 * it waits for the seat and follows the message to a verdict. This is the keyboard.
 */
export async function typeCommand(command: CommandOf<"type">, context: CommandContext): Promise<number> {
  const read = await typedTextOf(command, context);
  if ("failure" in read) {
    return reportFailure(context.report, { failure: usageFailure(read.failure) });
  }
  const { seat, isPaste, isEnter } = command;
  const characters = read.text.length;
  const outcome = await context.client.write({ seat, bytes: typedBytesOf(command, read.text) });
  return reportOutcome(context.report, {
    outcome,
    view: () =>
      viewOf({
        wire: { seat, characters, isPaste, isEnter },
        out: actionBlock({
          look: context.report.looks.out,
          text: [`typed ${characters} characters into `, named(seat)],
        }),
      }),
  });
}

/**
 * `interrupt`: types Ctrl-C into the seat, the single byte 0x03, with no Enter after it, as the fleet's
 * interrupt did. A harness in raw mode reads that byte as its own cancel key. A SIGINT to the seat's
 * process is not the same thing: an interactive claude shuts down on it instead of cancelling the turn.
 */
export function interruptCommand(command: CommandOf<"interrupt">, context: CommandContext): Promise<number> {
  const { seat } = command;
  return typeKey(
    {
      seat,
      key: INTERRUPT_KEY,
      bytes: keyBytes(INTERRUPT_KEY),
      done: ["interrupted ", named(seat), ` with ${INTERRUPT_KEY}`],
    },
    context,
  );
}
