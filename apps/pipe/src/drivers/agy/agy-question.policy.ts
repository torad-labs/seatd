import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";

/*
 * AGY asks for leave on its own screen: for the chat in a list that takes the editor's place, and for an agent the chat
 * started in a box over the editor. What is read here is what it shows now. Nothing of it is kept.
 */

/** How much of an argument must show when AGY hides the rest of a long one. */
const SHOWN_OF_HIDDEN = 40;
const SPACE = /\s+/gu;

interface Question {
  /** What AGY calls it: a command, file access, or the tool an agent asks for. */
  readonly title: string;
  /** What it says of the call, as it is drawn. */
  readonly details: string;
  /** How many rows down its list the first refusal stands. A box has no list. */
  readonly refusal: number;
  /** The agent that asks, when the chat itself does not. */
  readonly agent: string | undefined;
  /** The whole question, without the spaces that only its width decides. */
  readonly address: string;
}

const squeeze = (text: string): string => text.replace(SPACE, "");
const rowsOf = (frame: string): string[] =>
  frame
    .trimEnd()
    .split("\n")
    .map((row) => row.trimEnd());

/** The chat's own question: the list under the last border, whose first answer is a yes and is the one chosen. */
function listOf(rows: readonly string[], ui: TerminalProfile): Question | undefined {
  const border = rows.findLastIndex((row) => ui.patterns.border.test(row));
  const options = rows.map((row) => ui.patterns.option.exec(row)?.groups);
  const first = options.findLastIndex((option) => option?.number === "1");
  if (border < 1 || first < border || !rows[first]?.startsWith(ui.labels.prompt)) {
    return undefined;
  }
  const refused = options.find((option, i) => i > first && ui.patterns.refusal.test(option?.text ?? ""));
  if (refused === undefined || !ui.patterns.consent.test(options[first]?.text ?? "")) {
    return undefined;
  }
  const title = rows[border - 1]?.trim() ?? "";
  const details = rows.slice(border + 1, first).join("\n");
  const answers = options.slice(first).map((option) => option?.text ?? "");
  return {
    title,
    details,
    refusal: Number(refused.number) - 1,
    agent: undefined,
    address: squeeze([title, details, ...answers].join("\n")),
  };
}
/** The question of an agent the chat started. */
function boxOf(rows: readonly string[], ui: TerminalProfile): Question | undefined {
  const last = rows.findLastIndex((row) => ui.patterns.boxed.test(row));
  const before = rows.findLastIndex((row, i) => i < last && !ui.patterns.boxed.test(row));
  const box = rows
    .slice(before + 1, last + 1)
    .map((row) => ui.patterns.boxed.exec(row)?.groups?.row?.trim() ?? "");
  const title = ui.patterns.boxTitle.exec(box[0] ?? "")?.groups;
  if (title?.agent === undefined || title.tool === undefined || !ui.patterns.boxKeys.test(box.at(-1) ?? "")) {
    return undefined;
  }
  const details = box
    .slice(1, -1)
    .filter((row) => !ui.patterns.border.test(row))
    .join("\n");
  return {
    title: title.tool,
    details,
    refusal: 0,
    agent: title.agent,
    // Not the tool's name: AGY draws the same box first with one name for it and then with another.
    address: squeeze([title.agent, details].join("\n")),
  };
}
function questionOf(frame: string, ui = defaultTerminal): Question | undefined {
  const rows = rowsOf(frame);
  return listOf(rows, ui) ?? boxOf(rows, ui);
}

/** What the page AGY opens for an agent asks: nothing that takes a key now, this question of that agent, or another. */
function pageOf(
  frame: string,
  { agent, details }: Question,
  ui = defaultTerminal,
): "nothing" | "this" | "another" | undefined {
  const rows = rowsOf(frame);
  const top = rows.findIndex((row) => ui.patterns.page.test(row));
  if (top < 0) {
    return undefined;
  }
  const at = rows.findLastIndex((row) => row.includes(ui.labels.approval));
  const asked = rows.slice(at);
  const isAsked = asked.some((row) =>
    ui.patterns.refusal.test(ui.patterns.option.exec(`  ${row.trim()}`)?.groups?.text ?? ""),
  );
  if (at < 0 || !isAsked) {
    return "nothing";
  }
  const isThis =
    agent !== undefined &&
    squeeze(rows[top] ?? "").includes(squeeze(agent)) &&
    squeeze(asked.join("\n")).includes(squeeze(details));
  if (isThis) {
    return "this";
  }
  return "another";
}

/** How many of these texts the question shows. AGY hides all but the first rows of a long one. */
function shownIn({ details }: Question, texts: readonly string[], ui = defaultTerminal): number {
  const rows = details.split("\n");
  const end = rows.findIndex((row) => ui.patterns.hidden.test(row));
  let shown = squeeze(details);
  let length = Number.POSITIVE_INFINITY;
  if (end >= 0) {
    shown = squeeze(rows.slice(0, end).join("\n"));
    length = SHOWN_OF_HIDDEN;
  }
  return texts.filter((text) => text.trim() !== "" && shown.includes(squeeze(text).slice(0, length))).length;
}

export { pageOf, type Question, questionOf, shownIn };
