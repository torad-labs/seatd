// Goes through every use case of Claude Desktop on AGY, on the real `agy` with the person's own login, and writes down
// what works and what does not. Four chats run side by side, each a flow: a case is met once, in the chat a person
// would meet it in, and nothing is opened again for it. No case stops another.
//
//   bun run check:agy-use-cases                    this tree
//   bun run check:agy-use-cases --pipe <program>   a built seatd-pipe
//       --model <id> --other <id>                  the model to talk to, and the one to switch to
//       --only <flow>                              one of the four: tools, messages, session or asks
//       --case <words>                             with --only: just the case with these words in its name
//       --report <folder>                          where the report and the logs of what fails go
//
// It takes a few minutes and some of the quota, and needs `agy` signed in, so nothing runs it by itself.

import { realPathOf } from "../apps/pipe/src/adapters/host-files/real-path.adapter.ts";
import { messageOf } from "../packages/protocol/src/thrown-error.ts";
import { asksFlow } from "./_agy-use-case-asks.ts";
import type { Outcome, Run } from "./_agy-use-case-flow.ts";
import { messagesFlow } from "./_agy-use-case-messages.ts";
import { sessionFlow } from "./_agy-use-case-session.ts";
import { toolsFlow } from "./_agy-use-case-tools.ts";
import { TEMP_FOLDER } from "./environment.ts";

const SECOND_MS = 1000;
const FLOWS: Readonly<Record<string, (run: Run) => Promise<void>>> = {
  tools: toolsFlow,
  messages: messagesFlow,
  session: sessionFlow,
  asks: asksFlow,
};

/** What follows `name` on the command line. */
function optionOf(name: string): string | undefined {
  const at = Bun.argv.indexOf(name);
  if (at < 0) {
    return undefined;
  }
  return Bun.argv[at + 1];
}

function commandOf(program: string): readonly string[] {
  const source = Bun.fileURLToPath(new URL("../apps/pipe/src/main.ts", import.meta.url));
  const built = optionOf("--pipe");
  let pipe: readonly string[] = [process.execPath, source];
  if (built !== undefined) {
    pipe = [built];
  }
  // As the launcher of a Desktop session starts it: it stands where Claude Code would.
  return [...pipe, "--agy", `--agy-bin=${program}`, "--stands-in-for=/test/claude"];
}

function rowsOf(outcomes: readonly Outcome[]): string[] {
  return outcomes.map(({ flow, name, detail, seconds: took, log }) => {
    const row = `- **${flow}**: ${name} (${took} s)`;
    if (log === undefined) {
      return row;
    }
    return `${row}\n  - ${detail}\n  - log: ${log}`;
  });
}

const agy = Bun.which("agy");
if (agy === null) {
  console.error("agy is not on the PATH");
  process.exit(1);
}
const only = optionOf("--only");
if (only !== undefined && !(only in FLOWS)) {
  console.error(`there is no flow ${only}: ${Object.keys(FLOWS).join(", ")}`);
  process.exit(1);
}
const wanted = optionOf("--case");
if (wanted !== undefined && only === undefined) {
  console.error("--case needs --only <flow>, the flow that case is in");
  process.exit(1);
}
const began = Date.now();
const reports = optionOf("--report") ?? `${TEMP_FOLDER}/seatd-agy-use-cases-${began}`;
// The real path: AGY names its workspace by it, and /tmp is a link on macOS.
await Bun.$`mkdir -p ${reports}`;
const folder: string = (await realPathOf(reports)) ?? reports;
const chats = `${folder}/chats`;
await Promise.all(Object.keys(FLOWS).map(async (name) => await Bun.$`mkdir -p ${chats}/${name}`));
const run: Run = {
  command: commandOf(agy),
  folder: chats,
  reports: folder,
  model: optionOf("--model") ?? "claude-sonnet-5-5",
  other: optionOf("--other") ?? "claude-opus-5-5",
  ...(wanted !== undefined && { wanted }),
  outcomes: [],
};
console.log(`${run.command.join(" ")}\non ${run.model}, switching to ${run.other}\n`);
await Promise.all(
  Object.entries(FLOWS).map(async ([flow, play]) => {
    if (only !== undefined && only !== flow) {
      return;
    }
    try {
      await play(run);
    } catch (error: unknown) {
      // What ends a flow is a fault of its own; the cases after it were not met.
      const detail = messageOf(error);
      run.outcomes.push({ flow, name: "goes on to the end", hasWorked: false, detail, seconds: 0 });
      console.log(`FAILS  ${flow}: goes on to the end  ${detail}`);
    }
  }),
);
const works = run.outcomes.filter(({ hasWorked }) => hasWorked);
const lacking = run.outcomes.filter(({ isLacking }) => isLacking === true);
const fails = run.outcomes.filter(({ hasWorked, isLacking }) => !hasWorked && isLacking !== true);
const seconds = Math.round((Date.now() - began) / SECOND_MS);
const total = `${works.length} work, ${fails.length} do not, in ${seconds} s`;
const report: string[] = [`# AGY in Claude Desktop: ${total}`, "", "## Does not work", "", ...rowsOf(fails)];
const lacks = lacking.map(({ name, detail }) => `- ${name}: ${detail}`);
report.push("", "## AGY has no place for", "", ...lacks, "", "## Works", "", ...rowsOf(works), "");
await Bun.write(`${folder}/report.md`, report.join("\n"));
console.log(`\n${total}\n${folder}/report.md`);
process.exit(Number(fails.length > 0));
