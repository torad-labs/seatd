import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { afterAll, expect, test } from "../_linux-tests.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import { markOwnTable } from "./_own-proc.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

/*
 * A seat whose threads start or end while its children are read: the children of threads alive throughout are still
 * listed whole. A /proc is written as files, and a thread's children list changes at the one moment that matters,
 * mid-read: the list is a named pipe, and the program at its other end changes the threads (moves a thread folder in
 * or out, or replaces a thread's list as its children move to a survivor and its state turns to Z) before it
 * answers, so the read is under way and not yet done. A thread folder's parent link count is the filesystem's own,
 * as a /proc task folder's is proc_task_getattr()'s: the threads plus two.
 */

const LEADER = 4200;
const FIRST_THREAD = 4200;
const SECOND_THREAD = 4201;
const LATER_THREAD = 4202;
const FIRST_CHILD = 7001;
const SECOND_CHILD = 7002;
const LATER_CHILD = 7003;
/** More threads, each starting while the one before is read, than one read lists before it answers unknown. */
const ENDLESS_THREADS = 12;

/**
 * The program at a pipe's other end: opens the pipe, runs the change script with the paths after it, writes the
 * content to the pipe, and closes it. Should a read ever open the pipe again, it is answered after a while with
 * nothing, so a wrong read fails and never hangs.
 */
const PIPE_PROGRAM: string = String.raw`pipe=$1; content=$2; script=$3; shift 3
exec 3>"$pipe" || exit 1
sh -c "$script" change "$@" || exit 1
printf '%s\n' "$content" >&3
exec 3>&-
sleep 5
exec 3>"$pipe"`;

const folders: string[] = [];
const programs: ReturnType<typeof Bun.spawn>[] = [];

afterAll(async () => {
  for (const program of programs) {
    program.kill();
  }
  await Promise.all(programs.map((program) => program.exited));
  await Bun.spawn(["rm", "-rf", "--", ...folders]).exited;
});

interface Seat {
  readonly folder: string;
  readonly tasks: string;
  readonly facts: ProcessFacts;
}

/** A seat's /proc, written with its own self link and empty task, staged and ended folders. */
function writtenSeat(): Seat {
  const folder = `/tmp/seatd-children-${crypto.randomUUID()}`;
  folders.push(folder);
  const procRoot = `${folder}/proc`;
  const tasks = `${procRoot}/${LEADER}/task`;
  mkdirSync(tasks, { recursive: true });
  mkdirSync(`${folder}/staged`, { recursive: true });
  mkdirSync(`${folder}/ended`, { recursive: true });
  mkdirSync(`${folder}/pipes`, { recursive: true });
  markOwnTable(procRoot);
  return { folder, tasks, facts: createLinuxProcessFacts({ procRoot }) };
}

function statLine(thread: number, state: string): string {
  return `${thread} (seat) ${state} 1 ${LEADER} ${LEADER} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n`;
}

/** A thread folder with its stat line; it holds no children file unless the caller writes or links one. */
function writeThread(folder: string, thread: number, state: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/stat`, statLine(thread, state));
}

/** A regular file under the seat's staged folder, holding `content`; answers its path. */
function stagedFile(seat: Seat, content: string): string {
  const path = `${seat.folder}/staged/${crypto.randomUUID()}`;
  writeFileSync(path, content);
  return path;
}

/** Gives `link` a named pipe whose first read runs `change.script` over its paths, then answers `change.reply`. */
async function fifoLink(
  seat: Seat,
  link: string,
  change: { readonly reply: string; readonly script: string; readonly paths: readonly string[] },
): Promise<void> {
  const pipe = `${seat.folder}/pipes/${crypto.randomUUID()}`;
  await Bun.spawn(["mkfifo", "--", pipe]).exited;
  symlinkSync(pipe, link);
  programs.push(
    Bun.spawn(["sh", "-c", PIPE_PROGRAM, "pipe", pipe, change.reply, change.script, ...change.paths], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
}

/** Gives `thread` a named-pipe children link whose first read runs `change.script`, then answers `change.reply`. */
function fifoChildren(
  seat: Seat,
  thread: string,
  change: { readonly reply: string; readonly script: string; readonly paths: readonly string[] },
): Promise<void> {
  return fifoLink(seat, `${thread}/children`, change);
}

const REPLACE_AND_MOVE = 'mv -- "$1" "$2" && mv -- "$3" "$4"';
const THREE_MOVES = 'mv -- "$1" "$2" && mv -- "$3" "$4" && mv -- "$5" "$6"';

test("a thread that ends while its children are read is dropped and the answer stays known", async () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  const second = `${seat.tasks}/${SECOND_THREAD}`;
  writeThread(first, FIRST_THREAD, "S");
  writeThread(second, SECOND_THREAD, "S");
  const readyFirst = stagedFile(seat, `${FIRST_CHILD}\n`);
  const readySecond = stagedFile(seat, `${FIRST_CHILD}\n`);
  // Whichever thread is read first ends the other while its own list is answered, so the other is read after it
  // left task/ whichever order the folder lists them in.
  await fifoChildren(seat, first, {
    reply: `${FIRST_CHILD}`,
    script: REPLACE_AND_MOVE,
    paths: [readyFirst, `${first}/children`, second, `${seat.folder}/ended/${SECOND_THREAD}`],
  });
  await fifoChildren(seat, second, {
    reply: `${FIRST_CHILD}`,
    script: REPLACE_AND_MOVE,
    paths: [readySecond, `${second}/children`, first, `${seat.folder}/ended/${FIRST_THREAD}`],
  });
  expect(seat.facts.children(LEADER)).toEqual({ kind: "known", value: [FIRST_CHILD] });
});

test("a thread that starts while the children are read has its children listed too", async () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  const staged = `${seat.folder}/staged/${SECOND_THREAD}`;
  writeThread(first, FIRST_THREAD, "S");
  writeThread(staged, SECOND_THREAD, "S");
  writeFileSync(`${staged}/children`, `${SECOND_CHILD}\n`);
  const ready = stagedFile(seat, `${FIRST_CHILD}\n`);
  await fifoChildren(seat, first, {
    reply: `${FIRST_CHILD}`,
    script: REPLACE_AND_MOVE,
    paths: [staged, `${seat.tasks}/${SECOND_THREAD}`, ready, `${first}/children`],
  });
  expect(seat.facts.children(LEADER)).toEqual({ kind: "known", value: [FIRST_CHILD, SECOND_CHILD] });
});

test("a thread that ended before the read is skipped and its surviving sibling's children are listed", () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  const second = `${seat.tasks}/${SECOND_THREAD}`;
  writeThread(first, FIRST_THREAD, "Z");
  writeThread(second, SECOND_THREAD, "S");
  writeFileSync(`${second}/children`, `${SECOND_CHILD}\n`);
  expect(seat.facts.children(LEADER)).toEqual({ kind: "known", value: [SECOND_CHILD] });
});

test("a thread that ends during the read re-reads the survivor where its child moved", async () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  const second = `${seat.tasks}/${SECOND_THREAD}`;
  writeThread(first, FIRST_THREAD, "S");
  writeThread(second, SECOND_THREAD, "S");
  const survivorFirst = stagedFile(seat, `${SECOND_CHILD}\n`);
  const survivorSecond = stagedFile(seat, `${SECOND_CHILD}\n`);
  const endedFirst = stagedFile(seat, statLine(FIRST_THREAD, "Z"));
  const endedSecond = stagedFile(seat, statLine(SECOND_THREAD, "Z"));
  const empty = stagedFile(seat, "");
  await fifoChildren(seat, first, {
    reply: "",
    script: THREE_MOVES,
    paths: [survivorFirst, `${first}/children`, endedSecond, `${second}/stat`, empty, `${second}/children`],
  });
  await fifoChildren(seat, second, {
    reply: "",
    script: THREE_MOVES,
    paths: [survivorSecond, `${second}/children`, endedFirst, `${first}/stat`, empty, `${first}/children`],
  });
  expect(seat.facts.children(LEADER)).toEqual({ kind: "known", value: [SECOND_CHILD] });
});

test("a thread that vanishes before its state is read re-reads a survivor and the new thread", async () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  const second = `${seat.tasks}/${SECOND_THREAD}`;
  const later = `${seat.folder}/staged/${LATER_THREAD}`;
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  writeFileSync(`${first}/children`, `${FIRST_CHILD}\n`);
  writeFileSync(`${second}/children`, `${FIRST_CHILD}\n`);
  writeThread(later, LATER_THREAD, "S");
  writeFileSync(`${later}/children`, `${LATER_CHILD}\n`);
  const readyFirst = stagedFile(seat, statLine(FIRST_THREAD, "S"));
  const readySecond = stagedFile(seat, statLine(SECOND_THREAD, "S"));
  // Whichever thread's state is read first moves the other out and a new thread in, keeping task/'s link count equal
  // to the listing's thread count: only the state read after the move shows that the pass named a thread now gone.
  await fifoLink(seat, `${first}/stat`, {
    reply: statLine(FIRST_THREAD, "S"),
    script: THREE_MOVES,
    paths: [
      second,
      `${seat.folder}/ended/${SECOND_THREAD}`,
      later,
      `${seat.tasks}/${LATER_THREAD}`,
      readyFirst,
      `${first}/stat`,
    ],
  });
  await fifoLink(seat, `${second}/stat`, {
    reply: statLine(SECOND_THREAD, "S"),
    script: THREE_MOVES,
    paths: [
      first,
      `${seat.folder}/ended/${FIRST_THREAD}`,
      later,
      `${seat.tasks}/${LATER_THREAD}`,
      readySecond,
      `${second}/stat`,
    ],
  });
  expect(seat.facts.children(LEADER)).toEqual({ kind: "known", value: [FIRST_CHILD, LATER_CHILD] });
});

test("a seat whose threads never stop starting while they are read is unknown, never a shorter list", async () => {
  const seat = writtenSeat();
  const threads = Array.from({ length: ENDLESS_THREADS }, (_unused, place) => FIRST_THREAD + place);
  for (const [place, thread] of threads.entries()) {
    const next = threads[place + 1];
    const folder = `${seat.folder}/staged/${thread}`;
    const inTask = `${seat.tasks}/${thread}`;
    const ready = stagedFile(seat, `${FIRST_CHILD + place}\n`);
    writeThread(folder, thread, "S");
    if (next === undefined) {
      await fifoChildren(seat, folder, {
        reply: `${FIRST_CHILD + place}`,
        script: 'mv -- "$1" "$2"',
        paths: [ready, `${inTask}/children`],
      });
    } else {
      await fifoChildren(seat, folder, {
        reply: `${FIRST_CHILD + place}`,
        script: REPLACE_AND_MOVE,
        paths: [ready, `${inTask}/children`, `${seat.folder}/staged/${next}`, `${seat.tasks}/${next}`],
      });
    }
  }
  await Bun.spawn(["mv", "--", `${seat.folder}/staged/${FIRST_THREAD}`, `${seat.tasks}/${FIRST_THREAD}`])
    .exited;
  const read = seat.facts.children(LEADER);
  expect(read.kind).toBe("unreadable");
  expect(JSON.stringify(read)).toContain("did not hold still for 8 listings");
});
