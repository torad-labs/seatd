import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { afterAll, expect, test } from "@seatd/host/_linux-tests";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { markOwnTable } from "@seatd/host/linux/_own-proc";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { createProcessObserver } from "./process-observation.adapter.ts";
import type { ProcessObserver, ProcessOwner, ProcessWriters } from "./process-observation.types.ts";

/*
 * A seat whose program starts or ends threads while its descriptors are read, as a Bun program starts its threads
 * just after it starts: the seat's writers are still answered whole. A /proc is written as files, and a thread's
 * table changes at the one moment that matters, mid-read: one descriptor's fdinfo is a pipe, and the program at its
 * other end changes the threads (moves a thread's folder in or out, or makes a table refuse its reader as a thread
 * ending does) before it answers, so the read is under way and not yet done. The refusals (EACCES) are made with
 * permissions, which bind only a reader that is not root.
 */

const SCOPE = "seatd-spawn-threads-1.scope";
const LEADER = 4100;
/** The leader's first thread, whose table is read first, and the thread that starts or ends while it is read. */
const FIRST_THREAD = 4100;
const LATER_THREAD = 4101;
const START = 123_456;
/** The descriptor each thread holds: a log opened to read, or the session file opened to write. */
const LOG = 3;
const SESSION = 4;
/** fdinfo's flags for a descriptor open to read (O_RDONLY) and one open to write (O_WRONLY | O_APPEND). */
const READ_FLAGS = "0100000";
const WRITE_FLAGS = "02001";
/** A limit that holds a two-descriptor table, read once, and no more. */
const TWO_DESCRIPTORS = 2;
/** More threads, each starting while the one before is read, than one read lists before it answers unknown. */
const ENDLESS_THREADS = 12;
/**
 * The program at a pipe's other end: at the first read it runs `$2` over the paths after it, then answers a
 * read-only fdinfo. Should a read ever open the pipe again, it is answered with nothing after a while, so a wrong
 * read fails and never hangs.
 */
const PIPE_PROGRAM: string = String.raw`exec 3>"$1" && sh -c "$2" change "$3" "$4" "$5" && printf 'pos:\t0\nflags:\t${READ_FLAGS}\n' >&3
exec 3>&-
sleep 5
exec 3>"$1"`;
/** What a pipe's program does to the threads: moves `$1` to `$2`. */
const MOVE = 'mv -- "$1" "$2"';

const folders: string[] = [];
const programs: ReturnType<typeof Bun.spawn>[] = [];

afterAll(async () => {
  for (const program of programs) {
    program.kill();
  }
  // Each program's end is awaited, so nothing of theirs is still being given back while a later file counts its own.
  await Promise.all(programs.map((program) => program.exited));
  // A table made to refuse its reader is given back to its owner, so it can be removed.
  await Bun.spawn(["chmod", "-R", "u+rwx", "--", ...folders]).exited;
  await Bun.spawn(["rm", "-rf", "--", ...folders]).exited;
});

const owner: ProcessOwner = { pid: LEADER, scope: SCOPE };

/** A written /proc for one seat, and where its staged threads and files are kept. */
interface Seat {
  readonly folder: string;
  readonly tasks: string;
  readonly session: string;
  readonly observer: ProcessObserver;
  readonly facts: ProcessFacts;
}

/** A thread's folder at `folder`, its table holding `descriptor` open on `target`; its fdinfo is written apart. */
function writeThread(folder: string, held: { readonly descriptor: number; readonly target: string }): void {
  mkdirSync(`${folder}/fd`, { recursive: true });
  mkdirSync(`${folder}/fdinfo`, { recursive: true });
  symlinkSync(held.target, `${folder}/fd/${held.descriptor}`);
}

/** Gives `thread` a log whose fdinfo is a pipe: its first read runs `change.script` over its paths, then answers. */
async function logThatChanges(
  seat: Seat,
  thread: string,
  change: { readonly script: string; readonly paths: readonly string[] },
): Promise<void> {
  const pipe = `${seat.folder}/pipes/${crypto.randomUUID()}`;
  mkdirSync(`${seat.folder}/pipes`, { recursive: true });
  await Bun.spawn(["mkfifo", "--", pipe]).exited;
  writeThread(thread, { descriptor: LOG, target: `${seat.folder}/log` });
  symlinkSync(pipe, `${thread}/fdinfo/${LOG}`);
  programs.push(
    Bun.spawn(["sh", "-c", PIPE_PROGRAM, "pipe", pipe, change.script, ...change.paths], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
}

/** Gives `thread` the session file, open to write. */
function sessionThread(seat: Seat, thread: string): void {
  writeThread(thread, { descriptor: SESSION, target: seat.session });
  writeFileSync(`${thread}/fdinfo/${SESSION}`, `pos:\t0\nflags:\t${WRITE_FLAGS}\n`);
}

function statLine(thread: number, state: string): string {
  return `${thread} (harness) ${state} 1 ${LEADER} ${LEADER} 0 -1 0 0 0 0 0 1 2 0 0 20 0 1 0 ${START} 0 0\n`;
}

/** A seat whose scope holds its leader alone, its /proc holding the leader's stat line and no threads yet. */
function writtenSeat(): Seat {
  const folder = `/tmp/seatd-writer-threads-${crypto.randomUUID()}`;
  folders.push(folder);
  const procRoot = `${folder}/proc`;
  const tasks = `${procRoot}/${LEADER}/task`;
  mkdirSync(tasks, { recursive: true });
  mkdirSync(`${folder}/staged`, { recursive: true });
  mkdirSync(`${folder}/ended`, { recursive: true });
  writeFileSync(`${procRoot}/${LEADER}/stat`, statLine(LEADER, "S"));
  writeFileSync(`${folder}/log`, "");
  writeFileSync(`${folder}/session.jsonl`, "");
  markOwnTable(procRoot);
  const membership = createContainmentMembershipMemory();
  membership.place(SCOPE, [LEADER]);
  const facts = createLinuxProcessFacts({ procRoot });
  const observer = createProcessObserver({ facts, membership });
  return { folder, tasks, session: `${folder}/session.jsonl`, observer, facts };
}

function writtenPaths(writers: ProcessWriters): readonly (string | undefined)[] | "unknown" {
  if (writers.kind === "unknown") {
    return "unknown";
  }
  return writers.files.map((file) => file.path);
}

test("a thread that starts while the seat's descriptors are read is read too, so its session file is named", async () => {
  const seat = writtenSeat();
  const later = `${seat.folder}/staged/${LATER_THREAD}`;
  sessionThread(seat, later);
  await logThatChanges(seat, `${seat.tasks}/${FIRST_THREAD}`, {
    script: MOVE,
    paths: [later, `${seat.tasks}/${LATER_THREAD}`],
  });
  expect(writtenPaths(seat.observer.writers(owner, { isFresh: true }))).toEqual([seat.session]);
});

test("a thread that ends while its own table is read leaves the seat's writers known, whichever is read first", async () => {
  const seat = writtenSeat();
  sessionThread(seat, `${seat.tasks}/${FIRST_THREAD}`);
  // The ending thread's own descriptor ends it, so it ends mid-read whether its table is read first or last.
  const ending = `${seat.tasks}/${LATER_THREAD}`;
  await logThatChanges(seat, ending, {
    script: MOVE,
    paths: [ending, `${seat.folder}/ended/${LATER_THREAD}`],
  });
  expect(writtenPaths(seat.observer.writers(owner, { isFresh: true }))).toEqual([seat.session]);
});

test("a table refused while its thread ends is read again, and the seat's writers stay known", async () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  const later = `${seat.folder}/staged/${LATER_THREAD}`;
  // The first thread's table refuses its reader mid-read, as an ending thread's does, while a later thread starts...
  await logThatChanges(seat, first, {
    script: 'chmod 0 "$1/fd" && mv -- "$2" "$3"',
    paths: [first, later, `${seat.tasks}/${LATER_THREAD}`],
  });
  // ...and is gone once the later thread is read: the refusal was the end of it.
  sessionThread(seat, later);
  await logThatChanges(seat, later, {
    script: 'mv -- "$1" "$2" && chmod 700 "$2/fd"',
    paths: [first, `${seat.folder}/ended/${FIRST_THREAD}`],
  });
  expect(writtenPaths(seat.observer.writers(owner, { isFresh: true }))).toEqual([seat.session]);
});

test("a thread that has ended, whose table refuses its reader, holds nothing, and the seat's writers stay known", () => {
  const seat = writtenSeat();
  sessionThread(seat, `${seat.tasks}/${FIRST_THREAD}`);
  // A first thread that exited while another runs stays listed as a zombie. Its table refusing is a guard for a case
  // not seen on the kernel tested (descriptor-table.ts, ENDED_STATES): this drives the branch, not the kernel's behaviour.
  const ended = `${seat.tasks}/${LATER_THREAD}`;
  mkdirSync(`${ended}/fd`, { recursive: true });
  writeFileSync(`${ended}/stat`, statLine(LATER_THREAD, "Z"));
  chmodSync(`${ended}/fd`, 0);
  expect(writtenPaths(seat.observer.writers(owner, { isFresh: true }))).toEqual([seat.session]);
});

test("a seat whose threads never stop starting while they are read is unknown, never a shorter list", async () => {
  const seat = writtenSeat();
  const threads = Array.from({ length: ENDLESS_THREADS }, (_unused, place) => FIRST_THREAD + place);
  mkdirSync(`${seat.folder}/spare`);
  for (const [place, thread] of threads.entries()) {
    const at = `${seat.folder}/staged/${thread}`;
    const next = threads[place + 1];
    // Each thread's read starts the next; the last's answers as well as any, starting none, so the threads settle
    // after ENDLESS_THREADS listings: only a limit below that answers unknown.
    let paths = [`${seat.folder}/spare`, `${seat.folder}/ended/spare`];
    if (next !== undefined) {
      paths = [`${seat.folder}/staged/${next}`, `${seat.tasks}/${next}`];
    }
    await logThatChanges(seat, at, { script: MOVE, paths });
  }
  renameSync(`${seat.folder}/staged/${FIRST_THREAD}`, `${seat.tasks}/${FIRST_THREAD}`);
  expect(seat.observer.writers(owner, { isFresh: true })).toEqual({ kind: "unknown" });
});

test("a table read again because it grew is charged only for what it grew by", async () => {
  const seat = writtenSeat();
  const first = `${seat.tasks}/${FIRST_THREAD}`;
  // Mid-read, the table gains the session file, and the log's fdinfo becomes a plain file for the read that follows.
  await logThatChanges(seat, first, {
    script: `ln -s "$2" "$1/fd/${SESSION}" && printf 'flags:\\t${WRITE_FLAGS}\\n' > "$1/fdinfo/${SESSION}" && rm "$1/fdinfo/${LOG}" && printf 'flags:\\t${READ_FLAGS}\\n' > "$1/fdinfo/${LOG}"`,
    paths: [first, seat.session],
  });
  const read = seat.facts.openFiles(LEADER, TWO_DESCRIPTORS);
  expect(read.kind === "known" && read.value.descriptors).toBe(TWO_DESCRIPTORS);
});

test("a process whose every table refuses its reader is answered at once, naming the refusal", () => {
  const seat = writtenSeat();
  sessionThread(seat, `${seat.tasks}/${FIRST_THREAD}`);
  chmodSync(`${seat.tasks}/${FIRST_THREAD}/fd`, 0);
  const read = seat.facts.openFiles(LEADER, TWO_DESCRIPTORS);
  // The reason a read that gave up after every pass would give names the refusal too, so it is told apart by its words.
  expect(read.kind).toBe("unreadable");
  expect(JSON.stringify(read)).toContain("EACCES");
  expect(JSON.stringify(read)).not.toContain("did not hold still");
});
