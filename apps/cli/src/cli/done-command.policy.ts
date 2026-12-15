import { resolveWorkDir } from "@seatd/client/working-directory";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

/** Where a Done's result comes from: the words on the line, standard input, or a file. */
type DoneText =
  | { readonly kind: "words"; readonly text: string }
  /** Only a lone `-` reads standard input. */
  | { readonly kind: "stdin" }
  | { readonly kind: "file"; readonly path: string };

/** `seatd done`: the seat's own final result, and the work it answers. It names no seat: the token does. */
interface DoneCommand {
  readonly name: "done";
  readonly text: DoneText;
  readonly workId: string | undefined;
}

/** `seatd result <seat>`: one run's answer, the run `--episode` names or the seat's current or latest. */
interface ResultCommand {
  readonly name: "result";
  readonly seat: string;
  readonly episode: string | undefined;
}

function doneTextOf(tokens: CommandTokens, cwd: string): Result<DoneText, string> {
  const words = [...tokens.operands, ...(tokens.tail ?? [])];
  const file = tokens.values.get("--result-file");
  if (file !== undefined) {
    if (words.length > 0) {
      return err("give the result as words, as - for standard input, or with --result-file, not two of them");
    }
    return ok({ kind: "file", path: resolveWorkDir({ path: file, cwd }) });
  }
  // A seat runs this from its own tool calls, whose standard input may be a pipe that never closes: without a lone
  // `-`, nothing is read from it, and a bare `done` is a usage error rather than a wait that never ends.
  if (words.length === 0) {
    return err("no result text: give the words, - for standard input, or --result-file");
  }
  if (words.length === 1 && words[0] === "-") {
    return ok({ kind: "stdin" });
  }
  return ok({ kind: "words", text: words.join(" ") });
}

/** `done` and `result` as their words give them. */
function buildDoneCommand(
  name: "done" | "result",
  tokens: CommandTokens,
  cwd: string,
): Result<DoneCommand | ResultCommand, string> {
  if (name === "result") {
    return ok({ name, seat: operandAt(tokens, 0), episode: tokens.values.get("--episode") });
  }
  const text = doneTextOf(tokens, cwd);
  if (!text.ok) {
    return text;
  }
  return ok({ name, text: text.value, workId: tokens.values.get("--work-id") });
}

export type { DoneCommand, DoneText, ResultCommand };
export { buildDoneCommand };
