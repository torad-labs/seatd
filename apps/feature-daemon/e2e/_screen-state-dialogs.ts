import { frame } from "./_screen-state.ts";

interface DialogCase {
  readonly name: string;
  readonly text: string;
  readonly expected: "menu" | "question" | "unknown";
}

/** Actual owned layouts plus labelled synthetic malformed derivatives. No dialogs are answered. */
export async function dialogCases(): Promise<readonly DialogCase[]> {
  const menu = await frame("menu", "txt");
  const question = await frame("question", "txt");
  return [
    { name: "valid menu", text: menu, expected: "menu" },
    { name: "valid question", text: question, expected: "question" },
    {
      name: "menu selection moved",
      text: menu.replace("› 1.", "  1.").replace("  2.", "› 2."),
      expected: "menu",
    },
    {
      name: "question selection moved",
      text: question.replace("  › 1.", "    1.").replace("    2.", "  › 2."),
      expected: "question",
    },
    { name: "menu has two selections", text: menu.replace("  2.", "› 2."), expected: "unknown" },
    { name: "question has two selections", text: question.replace("    2.", "  › 2."), expected: "unknown" },
    { name: "menu has no selection", text: menu.replace("› 1.", "  1."), expected: "unknown" },
    { name: "question has no selection", text: question.replace("  › 1.", "    1."), expected: "unknown" },
    { name: "menu repeats an ordinal", text: menu.replace("  2.", "  1."), expected: "unknown" },
    { name: "question skips an ordinal", text: question.replace("    2.", "    4."), expected: "unknown" },
    {
      name: "question current exceeds total",
      text: question.replace("Question 1/1", "Question 2/1"),
      expected: "unknown",
    },
    {
      name: "question current is zero",
      text: question.replace("Question 1/1", "Question 0/1"),
      expected: "unknown",
    },
    {
      name: "question total is zero",
      text: question.replace("Question 1/1", "Question 1/0"),
      expected: "unknown",
    },
    {
      name: "unanswered exceeds total",
      text: question.replace("(1 unanswered)", "(2 unanswered)"),
      expected: "unknown",
    },
    {
      name: "valid later question",
      text: question.replace("Question 1/1", "Question 2/3"),
      expected: "question",
    },
  ];
}
