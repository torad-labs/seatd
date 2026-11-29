import { frame } from "./_screen-state.ts";

interface ContextCase {
  readonly name: string;
  readonly text: string;
  readonly expected: "prompt" | "working" | "question" | "approval" | "menu" | "unknown";
}

const ACTIVE = [
  ["working", "• Working"],
  ["question", "  Question"],
  ["approval", "  Would"],
  ["menu", "  Select"],
] as const;
const COMPOSER_PLACEHOLDER = "Ask Codex to do anything";
const HISTORY = "› Show an old dialog as a code example.\n\n• Historical transcript excerpt only:\n\n";
const UNCERTAIN_PREFIXES = [
  "  Question 2/1 (1 unanswered)\n",
  "  Question 1/1 (1 unanswered)\n",
  "  Would you like to run the following command?\n",
  "  Select Model and Effort\n",
  "• Working (0s • esc to interru\n",
  "unrecognized current UI\n",
  HISTORY,
  `${HISTORY}\`\`\`text\n`,
  `${HISTORY}~~~text\n`,
  "```text\n",
  "~~~text\n",
] as const;

/** Prompt captures remain historical when their complete rest evidence is quoted or unexplained. */
export async function restContextCases(): Promise<readonly ContextCase[]> {
  const cases: ContextCase[] = [];
  for (const name of ["initial", "completed"]) {
    const captured = (await frame(name)).trimEnd();
    cases.push({ name: `actual ${name} rest`, text: captured, expected: "prompt" });
    for (const prefix of UNCERTAIN_PREFIXES) {
      cases.push({
        name: `${name} uncertain rest prefix ${JSON.stringify(prefix)}`,
        text: prefix + captured,
        expected: "unknown",
      });
    }
  }
  const completed = (await frame("completed")).trimEnd().split("\n");
  const user = completed.findIndex((row) => row.includes("Reply with the synthetic fixture response."));
  const composer = completed.findLastIndex((row) => row.includes("Ask Codex to do anything"));
  if (user < 0 || composer <= user) {
    throw new Error("owned completed capture has no complete exchange");
  }
  const turn = completed.slice(user).join("\n");
  cases.push(
    { name: "completed exchange without startup", text: turn, expected: "prompt" },
    {
      name: "two completed exchanges",
      text: `${completed.slice(user, composer).join("\n")}\n${turn}`,
      expected: "prompt",
    },
    { name: "completion with unexplained preceding text", text: `unexplained\n${turn}`, expected: "unknown" },
    {
      name: "open example inside completed exchange",
      text: turn.replace(
        "Synthetic fixture response complete.",
        "Historical example:\n\n```text\nSynthetic fixture response complete.",
      ),
      expected: "unknown",
    },
    {
      name: "clipped exchange without user",
      text: completed.slice(user + 1).join("\n"),
      expected: "unknown",
    },
  );
  return cases;
}

/** Synthetic context derivatives of owned actual captures, never existing conversations. */
export async function contextCases(): Promise<readonly ContextCase[]> {
  const cases: ContextCase[] = [];
  for (const [state, header] of ACTIVE) {
    const captured = await frame(state, "txt");
    const start = captured.indexOf(header);
    if (start < 0) {
      throw new Error(`owned ${state} capture has no active header`);
    }
    const active = captured.slice(start).trimEnd();
    for (const prefix of ["", "\n\n", "› Owned synthetic turn.\n\n"]) {
      cases.push({
        name: `${state} supported prefix ${JSON.stringify(prefix)}`,
        text: prefix + active,
        expected: state,
      });
    }
    for (const prefix of UNCERTAIN_PREFIXES) {
      cases.push({
        name: `${state} uncertain prefix ${JSON.stringify(prefix)}`,
        text: prefix + active,
        expected: "unknown",
      });
    }
    cases.push({
      name: `${state} repeated complete UI`,
      text: `${active}\n\n${active}`,
      expected: "unknown",
    });
    if (state === "working") {
      if (!active.includes(COMPOSER_PLACEHOLDER)) {
        throw new Error("owned working capture has no composer");
      }
      cases.push({
        name: `${state} with input typed ahead in its composer`,
        text: active.replace(COMPOSER_PLACEHOLDER, "typed ahead of the turn"),
        expected: "unknown",
      });
    }
  }
  return cases;
}
