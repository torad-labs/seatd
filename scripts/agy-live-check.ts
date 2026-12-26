// The Gemini check that nothing stands in for: the real `agy`, a real model and the person's own login, driven the way
// Claude Desktop drives them and judged only by what reaches the screen. A stand-in answers as its author believed `agy`
// does, so it passed while every reply beside a background command came late and whole.
//
//   bun scripts/agy-live-check.ts                    this tree
//   bun scripts/agy-live-check.ts --pipe <program>   a built seatd-pipe
//   bun scripts/agy-live-check.ts --model <id>       another model than Gemini Helium
//
// `check:changed` runs it when code of a Gemini session changed. It takes about a minute and some of the quota, and
// needs `agy` signed in, so it cannot run on GitHub.

import { describeError } from "../apps/pipe/src/acp/acp-error.policy.ts";
import { LiveSession, looksUntil, type Turn } from "./agy-live-session.ts";
import { TEMP_FOLDER } from "./environment.ts";

const SECOND_MS = 1000;
/** How long the command of `leavesCommand` runs: longer than the reply beside it takes. */
const COMMAND_SECONDS = 30;
const SHOWN_CHARS = 600;
const DEFAULT_MODEL = "claude-antigravity--gem-helium";
/** A reply that streams comes in at least this many pieces, none of them more than half of it. */
const FEWEST_PIECES = 4;
const STORY = "Write a story of about 250 words about a harbor cat as plain text. Use no tools.";

const textOf = (turn: Turn): string => turn.pieces.map(({ text }) => text).join("");

function assertAnswered(turn: Turn): void {
  if (turn.result.subtype !== "success" || turn.result.is_error === true) {
    throw new Error(`the turn failed: ${JSON.stringify(turn.result).slice(0, SHOWN_CHARS)}`);
  }
}

/** The reply was on screen while it was written, not whole at its end. */
function assertStreamed(turn: Turn): void {
  assertAnswered(turn);
  const { length } = textOf(turn);
  const largest = Math.max(0, ...turn.pieces.map(({ text }) => text.length));
  if (turn.pieces.length < FEWEST_PIECES || largest > length / 2) {
    throw new Error(
      `the reply did not stream: ${length} characters in ${turn.pieces.length} piece(s), the largest ${largest}`,
    );
  }
}

function assertSays(turn: Turn, word: string): void {
  assertAnswered(turn);
  if (!textOf(turn).toLowerCase().includes(word)) {
    throw new Error(`the reply does not say "${word}": ${textOf(turn).slice(0, SHOWN_CHARS)}`);
  }
}

type Open = (args: readonly string[]) => LiveSession;
type Scenario = (open: Open, folder: string) => Promise<void>;

const fresh = (): string[] => ["--session-id", crypto.randomUUID()];

async function isWritten(path: string): Promise<boolean> {
  return await Bun.file(path).exists();
}

/** Has `agy` leave a command running that writes `done.txt` once it is over. */
async function leavesCommand(session: LiveSession): Promise<void> {
  assertAnswered(
    await session.ask(
      `Run this shell command as a background task and do not wait for it: sleep ${COMMAND_SECONDS}; echo finished > ${session.folder}/done.txt. Then reply with just: started.`,
    ),
  );
  if (await isWritten(`${session.folder}/done.txt`)) {
    throw new Error("the command was over before the next message, so nothing ran beside it");
  }
}

const SCENARIOS: Readonly<Record<string, Scenario>> = {
  "a reply streams": async (open: Open) => {
    assertStreamed(await open(fresh()).ask(STORY));
  },
  "a reply streams while a background command runs, and the command finishes": async (
    open: Open,
    folder: string,
  ) => {
    const session = open(fresh());
    await leavesCommand(session);
    const turn = await session.ask(STORY);
    assertStreamed(turn);
    if (await isWritten(`${folder}/done.txt`)) {
      throw new Error("the reply was over only after the command was");
    }
    await looksUntil(
      "the end of the background command",
      async () => (await isWritten(`${folder}/done.txt`)) || undefined,
    );
  },
  "a message sent while a reply is written is answered": async (open: Open) => {
    const session = open(fresh());
    session.say("Write a story of about 400 words about a lighthouse as plain text. Use no tools.");
    await session.until("the reply's first words", () => session.piecesFrom(0).at(0));
    session.say("Now answer this instead, in one word: what is the capital of France?");
    await session.until(
      "the answer",
      () =>
        session
          .piecesFrom(0)
          .map(({ text }) => text)
          .join("")
          .toLowerCase()
          .includes("paris") || undefined,
    );
  },
  "Stop ends a reply, and the next message is answered": async (open: Open) => {
    const session = open(fresh());
    session.say("Write a story of about 600 words about a lighthouse as plain text. Use no tools.");
    await session.until("the reply's first words", () => session.piecesFrom(0).at(0));
    session.interrupt();
    const stopped = await session.turn(0);
    if (stopped.result.subtype === "success") {
      throw new Error("the reply ran to its end after Stop");
    }
    assertSays(await session.ask("In one word: what is the capital of France?"), "paris");
  },
  "a session resumed later remembers": async (open: Open) => {
    const id = crypto.randomUUID();
    const first = open(["--session-id", id]);
    assertAnswered(await first.ask("Remember this codeword: marigold. Reply with just: noted."));
    await first.close();
    assertSays(
      await open(["--resume", id]).ask("What codeword did I give you? Reply with that word."),
      "marigold",
    );
  },
};

async function run(
  name: string,
  scenario: Scenario,
  options: { readonly command: readonly string[]; readonly model: string },
): Promise<boolean> {
  const folder = `${TEMP_FOLDER}/seatd-agy-live-${crypto.randomUUID()}`;
  await Bun.$`mkdir ${folder}`;
  const sessions: LiveSession[] = [];
  const open = (args: readonly string[]): LiveSession => {
    const session = new LiveSession({
      command: options.command,
      folder,
      args: [
        ...["--agy", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
        ...["--include-partial-messages", "--replay-user-messages", "--permission-mode", "bypassPermissions"],
        ...["--dangerously-skip-permissions", "--model", options.model, ...args],
      ],
    });
    sessions.push(session);
    return session;
  };
  const from = Date.now();
  let verdict = `pass  ${name}`;
  let hasPassed = true;
  try {
    await scenario(open, folder);
  } catch (error: unknown) {
    verdict = `FAIL  ${name}: ${describeError(error)}`;
    hasPassed = false;
  }
  await Promise.all(sessions.map((session) => session.close()));
  await Bun.$`rm -r ${folder}`;
  console.log(`  ${verdict} (${Math.round((Date.now() - from) / SECOND_MS)} s)`);
  return hasPassed;
}

/** What follows `name` on the command line. */
function optionOf(name: string): string | undefined {
  const at = Bun.argv.indexOf(name);
  if (at < 0) {
    return undefined;
  }
  return Bun.argv[at + 1];
}

const model: string = optionOf("--model") ?? DEFAULT_MODEL;
const pipe = optionOf("--pipe");
const source = Bun.fileURLToPath(new URL("../apps/pipe/src/main.ts", import.meta.url));
let command: readonly string[] = [process.execPath, source];
if (pipe !== undefined) {
  command = [pipe];
}
console.log(`agy live check: ${command.join(" ")} on ${model}`);
const passed: readonly boolean[] = await Promise.all(
  Object.entries(SCENARIOS).map(([name, scenario]) => run(name, scenario, { command, model })),
);
if (passed.includes(false)) {
  process.exitCode = 1;
}
