import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { afterAll, expect, test } from "@seatd/host/_linux-tests";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { markOwnTable } from "@seatd/host/linux/_own-proc";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createProcessObserver } from "./process-observation.adapter.ts";
import type { ProcessObserver, ProcessOwner, ProcessWriters } from "./process-observation.types.ts";

/*
 * A seat whose program starts or ends threads while its descriptors are read, as a Bun program starts its threads
 * just after it starts: the seat's writers are still answered whole. A /proc is written as files, and a thread's
 * table changes at the one moment that matters, mid-read: one descriptor's fdinfo is a pipe, and the program at its
 * other end moves a thread's folder in or out before it answers, so the read is under way and not yet done.
 */

const SCOPE = "seatd-spawn-threads-1.scope";
const LEADER = 4100;
/** The leader's first thread, whose table is read first, and the threads that start or end while it is read. */
const FIRST_THREAD = 4100;
const LATER_THREAD = 4101;
const START = 123_456;
/** The descriptor each thread holds: a log opened to read, or the session file opened to write. */
const LOG = 3;
const SESSION = 4;
/** fdinfo's flags for a descriptor open to read (O_RDONLY) and one open to write (O_WRONLY | O_APPEND). */
const READ_FLAGS = "0100000";
const WRITE_FLAGS = "02001";
/** More threads, each starting while the one before is read, than one read lists before it answers unknown. */
const ENDLESS_THREADS = 12;
/**
 * The program at a pipe's other end: at the first read it moves `$2` to `$3` and answers a read-only fdinfo. Should a
 * read ever open the pipe again, it is answered with nothing after a while, so a wrong read fails and never hangs.
 */
const PIPE_PROGRAM: string = String.raw`exec 3>"$1" && mv -- "$2" "$3" && printf 'pos:\t0\nflags:\t${READ_FLAGS}\n' >&3
exec 3>&-
sleep 5
exec 3>"$1"`;

const folders: string[] = [];
const programs: ReturnType<typeof Bun.spawn>[] = [];

afterAll(async () => {
  for (const program of programs) {
    program.kill();
  }
  await Bun.spawn(["rm", "-rf", "--", ...folders]).exited;
});

const owner: ProcessOwner = { pid: LEADER, scope: SCOPE };

/** A written /proc for one seat, and where its staged threads and files are kept. */
interface Seat {
  readonly folder: string;
  readonly tasks: string;
  readonly session: string;
  readonly observer: ProcessObserver;
}

/** A thread's folder at `folder`, its table holding `descriptor` open on `target`; its fdinfo is written apart. */
function writeThread(folder: string, held: { readonly descriptor: number; readonly target: string }): void {
  mkdirSync(`${folder}/fd`, { recursive: true });
  mkdirSync(`${folder}/fdinfo`, { recursive: true });
  symlinkSync(held.target, `${folder}/fd/${held.descriptor}`);
}

/** Gives `thread` a log whose fdinfo is a pipe: the first read of it moves `from` to `to`, then answers. */
async function logThatMoves(
  seat: Seat,
  thread: string,
  move: { readonly from: string; readonly to: string },
): Promise<void> {
  const pipe = `${seat.folder}/pipes/${crypto.randomUUID()}`;
  mkdirSync(`${seat.folder}/pipes`, { recursive: true });
  await Bun.spawn(["mkfifo", "--", pipe]).exited;
  writeThread(thread, { descriptor: LOG, target: `${seat.folder}/log` });
  symlinkSync(pipe, `${thread}/fdinfo/${LOG}`);
  programs.push(
    Bun.spawn(["sh", "-c", PIPE_PROGRAM, "pipe", pipe, move.from, move.to], {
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

/** A seat whose scope holds its leader alone, its /proc holding the leader's stat line and no threads yet. */
function writtenSeat(): Seat {
  const folder = `/tmp/seatd-writer-threads-${crypto.randomUUID()}`;
  folders.push(folder);
  const procRoot = `${folder}/proc`;
  const tasks = `${procRoot}/${LEADER}/task`;
  mkdirSync(tasks, { recursive: true });
  mkdirSync(`${folder}/staged`, { recursive: true });
  writeFileSync(
    `${procRoot}/${LEADER}/stat`,
    `${LEADER} (harness) S 1 ${LEADER} ${LEADER} 0 -1 0 0 0 0 0 1 2 0 0 20 0 1 0 ${START} 0 0\n`,
  );
  writeFileSync(`${folder}/log`, "");
  writeFileSync(`${folder}/session.jsonl`, "");
  markOwnTable(procRoot);
  const membership = createContainmentMembershipMemory();
  membership.place(SCOPE, [LEADER]);
  const observer = createProcessObserver({ facts: createLinuxProcessFacts({ procRoot }), membership });
  return { folder, tasks, session: `${folder}/session.jsonl`, observer };
}

function writtenPaths(writers: ProcessWriters): readonly string[] | "unknown" {
  if (writers.kind === "unknown") {
    return "unknown";
  }
  return writers.files.map((file) => file.path);
}

test("a thread that starts while the seat's descriptors are read is read too, so its session file is named", async () => {
  const seat = writtenSeat();
  const later = `${seat.folder}/staged/${LATER_THREAD}`;
  sessionThread(seat, later);
  await logThatMoves(seat, `${seat.tasks}/${FIRST_THREAD}`, {
    from: later,
    to: `${seat.tasks}/${LATER_THREAD}`,
  });
  expect(writtenPaths(seat.observer.writers(owner, { isFresh: true }))).toEqual([seat.session]);
});

test("a thread that ends while the seat's descriptors are read leaves the seat's writers known", async () => {
  const seat = writtenSeat();
  const later = `${seat.tasks}/${LATER_THREAD}`;
  sessionThread(seat, later);
  await logThatMoves(seat, `${seat.tasks}/${FIRST_THREAD}`, { from: later, to: `${seat.folder}/ended` });
  // Read before it ended or not, the ended thread's file is held no longer: either answer is the seat's whole.
  const whole: (readonly string[] | "unknown")[] = [[], [seat.session]];
  expect(whole).toContainEqual(writtenPaths(seat.observer.writers(owner, { isFresh: true })));
});

test("a seat whose threads never stop starting while they are read is unknown, never a shorter list", async () => {
  const seat = writtenSeat();
  const threads = Array.from({ length: ENDLESS_THREADS }, (_unused, place) => FIRST_THREAD + place);
  for (const [place, thread] of threads.entries()) {
    const at = `${seat.folder}/staged/${thread}`;
    const next = threads[place + 1] ?? LEADER + ENDLESS_THREADS;
    await logThatMoves(seat, at, { from: `${seat.folder}/staged/${next}`, to: `${seat.tasks}/${next}` });
  }
  renameSync(`${seat.folder}/staged/${FIRST_THREAD}`, `${seat.tasks}/${FIRST_THREAD}`);
  expect(seat.observer.writers(owner, { isFresh: true })).toEqual({ kind: "unknown" });
});
