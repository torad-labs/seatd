import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { typedInvocation } from "../cli/command-alias.policy.ts";
import { type Field, headingLine, tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { actionBlock, named, textField } from "./action-view.policy.ts";

const TABLE_INDENT = "  ";

/** What the verb did, in the words of its line. */
function doneText(verb: SessionVerb, result: SessionInspection): Line {
  switch (verb) {
    case "sessionBind":
      return ["bound ", named(result.seat), ` to session ${result.sessionId ?? "none"}`];
    case "sessionClear":
      return ["cleared the session of ", named(result.seat)];
    default:
      return ["inspected the session of ", named(result.seat)];
  }
}

/** The facts of the inspection: where it stands and why, what it covered, and the selection to pass on. */
function factsOf(result: SessionInspection): Field[] {
  const fields: Field[] = [
    { label: "state", value: [toned("accent", result.state)] },
    textField("reason", result.reason),
    textField("coverage", result.coverage),
  ];
  if (result.sessionId !== null) {
    fields.push(textField("session", result.sessionId));
  }
  if (result.selection !== null) {
    fields.push(textField("selection", result.selection));
  }
  return fields;
}

/**
 * A session verb's answer: its line, the inspection's facts, and the candidates as a numbered table, with how
 * to bind one of them, passing the selection this inspection was made against.
 */
export function sessionBlock(input: {
  readonly verb: SessionVerb;
  readonly result: SessionInspection;
  readonly look: Look;
}): Block {
  const { verb, result, look } = input;
  const block = actionBlock({ look, text: doneText(verb, result), fields: factsOf(result) });
  if (result.candidates.length === 0) {
    return block;
  }
  const rows = result.candidates.map((candidate, index) => [
    String(index + 1),
    candidate.sessionId,
    candidate.path,
  ]);
  const lines: Line[] = [
    ...block,
    headingLine("candidates"),
    ...tableLines({ head: ["#", "session", "path"], rows, indent: TABLE_INDENT }),
  ];
  if (result.selection !== null) {
    lines.push([
      TABLE_INDENT,
      toned(
        "dim",
        `${glyphsOf(look).arrow} ${typedInvocation("sessionBind")} ${result.seat} <session> ${result.selection}`,
      ),
    ]);
  }
  return lines;
}

/** Which session verb answered: each says what it did to the seat's session in its own line. */
export type SessionVerb = "sessionInspect" | "sessionBind" | "sessionClear";
