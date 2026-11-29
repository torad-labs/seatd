// Records a new screen corpus file from a live command: the raw chunks its PTY delivers at 80x24, in order,
// written to fixtures/screen-corpus/<name>.json (the format is packages/screen-engine/src/recording.ts).
//   bun scripts/freeze-corpus.ts <name> <seconds> <command...>
// The real engine answers the terminal's queries (cursor position, device attributes), so full-screen
// programs start up as they do in a seat. The command is killed after <seconds>.
//   RECORD_CWD   folder to run the command in; defaults to the current one
//   TYPE_TEXT    keys typed into the program one at a time and erased again, three rounds, never submitted
//   TYPE_AFTER   milliseconds to wait before typing; defaults to 4000
// A recording is never replaced: the frozen frames in fixtures/screen-corpus/frames answer for it.
import { encodeRecording } from "../packages/screen-engine/src/recording.ts";
import { RioScreen } from "../packages/screen-engine/src/rio-screen.ts";

const CORPUS_DIR = Bun.fileURLToPath(new URL("../fixtures/screen-corpus/", import.meta.url));
const COLS = 80;
const ROWS = 24;
const TERM = "xterm-256color";
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const USAGE = "usage: bun scripts/freeze-corpus.ts <name> <seconds> <command...>";
const DEFAULT_TYPE_AFTER_MS = 4000;
const TYPE_ROUNDS = 3;
const KEY_DELAY_MS = 25;
const ERASE_DELAY_MS = 10;
const MS_PER_SECOND = 1000;
const SUMMARY_ROWS = 6;
const BACKSPACE = "\x7f";

interface Request {
  readonly recordingName: string;
  readonly seconds: number;
  readonly command: string[];
}

/** What the PTY delivered, and how many times the engine answered a query of the program's. */
interface Recording {
  readonly chunks: Uint8Array[];
  replyCount: number;
}

const requestOf = (argv: readonly string[]): Request | undefined => {
  const [recordingName, secondsText, ...command] = argv;
  const seconds = Number(secondsText);
  if (recordingName === undefined || !NAME_PATTERN.test(recordingName)) {
    return undefined;
  }
  if (Number.isNaN(seconds) || seconds <= 0 || command.length === 0) {
    return undefined;
  }
  return { recordingName, seconds, command };
};

/** Starts the command on a PTY of the engine's size. What the PTY delivers is kept, and what the engine answers goes back. */
const spawnRecorded = (command: string[], screen: RioScreen, recording: Recording): Bun.Subprocess =>
  Bun.spawn(command, {
    cwd: Bun.env.RECORD_CWD ?? process.cwd(),
    env: Object.fromEntries([
      ...Object.entries(Bun.env),
      ["TERM", TERM],
      ["COLUMNS", String(COLS)],
      ["LINES", String(ROWS)],
    ]),
    terminal: {
      cols: COLS,
      rows: ROWS,
      name: TERM,
      data(terminal: Bun.Terminal, chunk: Uint8Array): void {
        recording.chunks.push(chunk.slice());
        screen.feed(chunk);
        const replies = screen.takeReplies();
        if (replies.length > 0) {
          recording.replyCount += 1;
          terminal.write(replies);
        }
      },
    },
  });

/** Sends each unit in turn, a delay after each, and stops as soon as the program is done. */
const sendEach = async (
  units: Iterable<string>,
  delayMs: number,
  write: (text: string) => unknown,
  signal: AbortSignal,
): Promise<void> => {
  for (const unit of units) {
    if (signal.aborted) {
      return;
    }
    write(unit);
    await Bun.sleep(delayMs);
  }
};

/** Types the text a key at a time and erases it again, once per round, as long as the program runs. */
const typeRounds = async (
  write: (text: string) => unknown,
  typeText: string,
  signal: AbortSignal,
): Promise<void> => {
  for (let round = 0; round < TYPE_ROUNDS && !signal.aborted; round += 1) {
    await sendEach(typeText, KEY_DELAY_MS, write, signal);
    // One backspace for each UTF-16 unit of the text, which is what its length counts.
    await sendEach(
      typeText.split("").map(() => BACKSPACE),
      ERASE_DELAY_MS,
      write,
      signal,
    );
  }
};

/** Runs the command until it exits or `seconds` pass, typing TYPE_TEXT into it when that is set. */
const runSession = async (request: Request, screen: RioScreen, recording: Recording): Promise<void> => {
  const child = spawnRecorded(request.command, screen, recording);
  const stop = new AbortController();
  const timer = setTimeout(() => {
    stop.abort();
    child.kill("SIGTERM");
  }, request.seconds * MS_PER_SECOND);
  const exited = child.exited.then(() => {
    stop.abort();
  });

  const typeText = Bun.env.TYPE_TEXT;
  if (typeText && !stop.signal.aborted) {
    await Bun.sleep(Number(Bun.env.TYPE_AFTER ?? DEFAULT_TYPE_AFTER_MS));
    await typeRounds((text) => child.terminal?.write(text), typeText, stop.signal);
  }

  await exited;
  clearTimeout(timer);
};

const main = async (): Promise<0 | 1 | 2> => {
  const request = requestOf(Bun.argv.slice(2));
  if (request === undefined) {
    console.error(USAGE);
    return 2;
  }
  const { recordingName } = request;
  const output = `${CORPUS_DIR}${recordingName}.json`;
  if (await Bun.file(output).exists()) {
    console.error(`${output} exists; a recording is never replaced`);
    return 1;
  }

  using screen = new RioScreen({ cols: COLS, rows: ROWS });
  const recording: Recording = { chunks: [], replyCount: 0 };
  await runSession(request, screen, recording);

  await Bun.write(output, encodeRecording(recording.chunks));
  const bytes = recording.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  console.log(
    `${recordingName}: ${recording.chunks.length} chunks, ${bytes} bytes, ${recording.replyCount} query replies sent`,
  );
  const frameRows = screen.frame().split("\n");
  console.log(frameRows.slice(0, SUMMARY_ROWS).join("\n"));
  return 0;
};

process.exitCode = await main();
