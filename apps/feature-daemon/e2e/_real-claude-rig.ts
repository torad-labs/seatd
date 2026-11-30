import type { SeatdClient } from "@seatd/client/seatd-client";
import { type Answer, connectInbox, type InboxSocket } from "./_inbox-socket.ts";
import { bootPlainDaemon, type PlainDaemon, type PlainPlace, removePlace } from "./_plain-daemon.ts";

/*
 * What the real-Claude proof of the turn inbox runs on (turn-inbox-claude.e2e.test.ts): a candidate daemon started from
 * this tree on a private root under /tmp, never the fleet's, and each seat Claude Code runs in, reached only through
 * its inbox socket. Real time, a real PTY, a real Claude Code under the guest's own login: nothing is copied or faked.
 * It runs only on a machine its operator names for it; scripts/turn-inbox-real-claude.sh is its one entry.
 */

const PRIVATE_DIR = "/tmp/seatd-turn-inbox";
const SEAT_PREFIX = "turn-inbox-";
const POLL_MS = 250;
const SECOND_MS = 1000;
const WORKING_LINE = /^\S [^\n]+… \(\d+s\)$/mu;
const TRUST_DIALOG = /trust this folder|Do you trust/iu;
const PROMPT_GLYPH = /❯/u;
const LOGIN_ENV: readonly (readonly [string, string])[] = [];

interface Rig {
  readonly daemon: PlainDaemon;
  readonly workDir: string;
  readonly seats: string[];
}

function required(name: string): string {
  const value = Bun.env[name];
  if (value === undefined || value === "") {
    throw new Error(
      `${name} must be set: scripts/turn-inbox-real-claude.sh sets it, and nothing else should run this`,
    );
  }
  return value;
}

async function until<Found>(
  probe: () => Promise<Found | undefined> | Found | undefined,
  options: { readonly seconds: number; readonly what: string },
): Promise<Found> {
  const deadline = Date.now() + options.seconds * SECOND_MS;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== undefined) {
      return found;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`never saw ${options.what} within ${options.seconds} s`);
}

/** The candidate daemon on its private root, under the guest's own HOME so Claude Code finds its login. */
async function startRig(): Promise<Rig> {
  const home = required("HOME");
  const place: PlainPlace = { dir: PRIVATE_DIR, home, root: `${PRIVATE_DIR}/root`, isRootNamed: true };
  await removePlace(place);
  await Bun.spawn(["mkdir", "-m", "700", "-p", place.root]).exited;
  const daemon = await bootPlainDaemon(place, Object.fromEntries([...LOGIN_ENV, ["HOME", home]]));
  return { daemon, workDir: required("TURN_INBOX_TRUSTED_DIR"), seats: [] };
}

/** Stops every seat this proof started, then the daemon, whatever failed. */
async function stopRig(rig: Rig | undefined): Promise<void> {
  if (rig === undefined) {
    return;
  }
  const errors: unknown[] = [];
  for (const seat of rig.seats) {
    try {
      await rig.daemon.host.kill(seat);
    } catch (error: unknown) {
      errors.push(new Error(`failed to kill seat ${seat} during teardown`, { cause: error }));
    }
  }
  try {
    await rig.daemon.close();
  } catch (error: unknown) {
    errors.push(new Error("failed to close daemon during teardown", { cause: error }));
  }
  try {
    await removePlace({ dir: PRIVATE_DIR, home: "", root: "", isRootNamed: true });
  } catch (error: unknown) {
    errors.push(new Error("failed to remove rig directory during teardown", { cause: error }));
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "real-claude rig teardown failed");
  }
}

function screenOf(host: SeatdClient, seat: string): Promise<string> {
  return host.readScreen(seat).then((read) => {
    if (read.ok && "frame" in read.value) {
      return read.value.frame;
    }
    return "";
  });
}

/** Starts one Claude Code seat (haiku, plan mode) and waits until its box is drawn and its inbox socket exists. */
async function startSeat(
  rig: Rig,
  suffix: string,
): Promise<{ readonly seat: string; readonly inbox: string }> {
  const seat = `${SEAT_PREFIX}${suffix}`;
  // On macOS the door reaches Claude Code as a launch argument (13's leftover work; Local Network Privacy denies a
  // non-Apple program under a holder the `.lan` addresses, and the tailnet address of the door works). Nothing is
  // written to Claude Code's own settings or sign-in; on Linux the guest's own login answers, so the variable is unset.
  const doorSettings = Bun.env.TURN_INBOX_CLAUDE_SETTINGS;
  const doorArgs: string[] = [];
  if (doorSettings !== undefined && doorSettings !== "") {
    doorArgs.push("--settings", doorSettings);
  }
  const spawned = await rig.daemon.host.spawn({
    seat,
    provider: "claude",
    workDir: rig.workDir,
    extraArgs: ["--model", "claude-haiku-5-5", "--permission-mode", "plan", ...doorArgs],
  });
  if (!spawned.ok) {
    throw new Error(`the spawn of ${seat} was refused: ${spawned.error.reason}`);
  }
  rig.seats.push(seat);
  const inbox = await until(
    async () => {
      const listed = await rig.daemon.host.list();
      if (!listed.ok) {
        return;
      }
      return listed.value.seats.find((row) => row.seat === seat)?.inbox;
    },
    { seconds: 60, what: `the inbox of ${seat}` },
  );
  await until(
    async () => {
      const frame = await screenOf(rig.daemon.host, seat);
      if (TRUST_DIALOG.test(frame)) {
        throw new Error(`${seat} shows a trust dialog: ${rig.workDir} is not a folder Claude Code trusts`);
      }
      if (PROMPT_GLYPH.test(frame)) {
        return true;
      }
    },
    { seconds: 90, what: `${seat}'s prompt box` },
  );
  return { seat, inbox };
}

async function connect(inbox: string): Promise<InboxSocket> {
  return await connectInbox(inbox);
}

/** Waits until the socket has heard a receipt for the message. */
function untilHeard(
  socket: InboxSocket,
  wanted: { readonly id: string; readonly receipt: string; readonly seconds: number },
): Promise<Answer> {
  return until(() => socket.heard().find((a) => a.id === wanted.id && a.receipt === wanted.receipt), {
    seconds: wanted.seconds,
    what: `${wanted.receipt} for ${wanted.id}`,
  });
}

function isWorking(frame: string): boolean {
  return WORKING_LINE.test(frame);
}

/** Types bytes into the seat as a person at the desk would, through the daemon's own write verb. */
async function typeAtDesk(rig: Rig, seat: string, bytes: string): Promise<void> {
  const written = await rig.daemon.host.write({ seat, bytes });
  if (!written.ok) {
    throw new Error(`the write to ${seat} was refused: ${written.error.reason}`);
  }
}

/** Erases the box at the desk: one DEL per character, which also takes a whole paste marker. */
async function clearBox(rig: Rig, seat: string, length: number): Promise<void> {
  await typeAtDesk(rig, seat, "\u007f".repeat(length));
}

/** The user turns of the newest transcript under the guest's Claude folder for the work folder, for assertions only. */
async function userTurns(workDir: string): Promise<string[]> {
  const slug = workDir.replaceAll(/[^A-Za-z0-9]/gu, "-");
  const folder = `${required("HOME")}/.claude/projects/${slug}`;
  const names = (await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: folder }))).sort();
  const turns: string[] = [];
  for (const name of names) {
    const text = await Bun.file(`${folder}/${name}`).text();
    for (const line of text.split("\n").filter((l) => l.startsWith("{"))) {
      const record: unknown = JSON.parse(line);
      turns.push(...userTextOf(record));
    }
  }
  return turns;
}

function userTextOf(record: unknown): string[] {
  if (
    typeof record !== "object" ||
    record === null ||
    !("type" in record) ||
    record.type !== "user" ||
    !("message" in record)
  ) {
    return [];
  }
  const { message } = record;
  if (typeof message !== "object" || message === null || !("content" in message)) {
    return [];
  }
  if (typeof message.content === "string") {
    return [message.content];
  }
  if (!Array.isArray(message.content)) {
    return [];
  }
  return message.content.flatMap((part: unknown) => {
    if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string") {
      return [part.text];
    }
    return [];
  });
}

function describedState(isWorkingWanted: boolean): "working" | "stopped" {
  if (isWorkingWanted) {
    return "working";
  }
  return "stopped";
}

/** Waits until the seat's screen shows the program working (or, with `isNot`, no longer working). */
function untilWorking(
  rig: Rig,
  seat: string,
  options: { readonly isNot?: boolean; readonly seconds: number },
): Promise<true> {
  const wanted = options.isNot !== true;
  return until(
    async (): Promise<true | undefined> => {
      if (isWorking(await screenOf(rig.daemon.host, seat)) === wanted) {
        return true;
      }
      return undefined;
    },
    { seconds: options.seconds, what: `the session ${describedState(wanted)}` },
  );
}

/** Waits until a user turn in the session's transcript holds `text`, and answers that turn. */
function untilTurnHolds(rig: Rig, text: string, seconds: number): Promise<string> {
  return until(async () => (await userTurns(rig.workDir)).find((turn) => turn.includes(text)), {
    seconds,
    what: `a user turn holding ${text}`,
  });
}

export type { Rig };
export {
  clearBox,
  connect,
  isWorking,
  screenOf,
  startRig,
  startSeat,
  stopRig,
  typeAtDesk,
  until,
  untilHeard,
  untilTurnHolds,
  untilWorking,
  userTurns,
};
