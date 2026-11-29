import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import { awaitValue } from "./_awaits.ts";
import { claudeSeatLauncher } from "./_claude-seat.ts";
import { createCleanups } from "./_cleanups.ts";
import { bootWithWorkDir } from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { type BootedDaemon, bootDaemon, makeHome, scriptOf, unwrap } from "./_harness.ts";
import { connectInbox, untilReceipt } from "./_inbox-socket.ts";
import { desktopSession } from "./_pipe-desktop.ts";

/*
 * `resolveSession` and `inboxStatus` through a real daemon (35-durable-turn-inbox.md section 10, step J): a seat
 * resolves by its name to the socket `list` shows, a session seatd does not run is refused `session-not-held` with
 * nothing typed anywhere, and an item's answers are read from the store after its seat ended. Only the PTY is a fake:
 * a Claude-like prompt box (_claude-box-program.ts) draws in the seat's terminal. A pipe seat Claude Desktop started
 * resolves by its Desktop `local_…` id: the real `seatd-pipe` runs the Claude Code stand-in (_pipe-desktop.ts).
 */

const SEAT = "builder-a";
/** A session id a tmux pane's program writes, which no seat of this daemon runs. */
const TMUX_SESSION = "c0ffee00-1111-4222-8333-444455556666";
/** The pipe seat `seatd-pipe` registers for the Desktop session. */
const PIPE_SEAT = "desk";
const PIPE_SESSION = "5e55a0f0-0000-4000-8000-000000000003";
/** The Desktop session that started the pipe seat, as Desktop names it. */
const DESKTOP_ID = "local_2c9c7404-6835-4311-8fff-b11ab2550f03";
/** A Desktop session id in Desktop's own shape that started no seat of this daemon. */
const OTHER_DESKTOP_ID = "local_2c9c7404-6835-4311-8fff-b11ab2550f99";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const world = createFleetWorld();
afterEach(world.runAll);

async function bootWithSeat(): Promise<{ readonly daemon: BootedDaemon; readonly program: ClaudeBox }> {
  const home = await makeHome();
  const programs = new Map<string, ClaudeBox>();
  const daemon = await bootDaemon(home, { launcher: claudeSeatLauncher(programs) });
  cleanups.add(async () => {
    await daemon.stop().catch(() => undefined);
    await home.remove();
  });
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "claude" }));
  const program = programs.get(SEAT);
  if (program === undefined) {
    throw new Error(`seat ${SEAT} was never started`);
  }
  return { daemon, program };
}

function inboxOf(daemon: BootedDaemon | FleetDaemon, seat: string = SEAT): Promise<string> {
  return awaitValue(
    daemon,
    async (): Promise<string | undefined> =>
      unwrap(await daemon.host.list()).seats.find((row) => row.seat === seat)?.inbox,
    { what: `the inbox of ${seat}` },
  );
}

test("a seat resolves by its name to the socket list shows, with its run", async () => {
  const { daemon } = await bootWithSeat();
  const inbox = await inboxOf(daemon);

  const resolved = unwrap(await daemon.host.resolveSession({ seat: SEAT }));

  expect(resolved).toMatchObject({ kind: "resolved", seat: SEAT, name: SEAT, io: "pty", inbox });
  expect(resolved.kind === "resolved" && resolved.run > 0).toBe(true);
});

test("a tmux pane's session id is refused session-not-held, and nothing is typed into the seat", async () => {
  const { daemon, program } = await bootWithSeat();
  await inboxOf(daemon);
  const before = program.received().length;

  const refused = unwrap(await daemon.host.resolveSession({ sessionId: TMUX_SESSION }));

  expect(refused).toEqual({
    kind: "refused",
    reason: "session-not-held",
    detail: undefined,
    seat: undefined,
  });
  expect(program.received().length).toBe(before);
  expect(program.turns()).toEqual([]);
});

test("inboxStatus answers an item from the store after its seat ended", async () => {
  const { daemon } = await bootWithSeat();
  const socket = await connectInbox(await inboxOf(daemon));
  socket.send({ id: "m1", text: "ship it", from: "phone" });
  await untilReceipt(daemon, socket, { id: "m1", receipt: "entered" });

  unwrap(await daemon.host.kill(SEAT));
  await untilReceipt(daemon, socket, { id: "m1", receipt: "unconfirmed" });

  const status = unwrap(await daemon.host.inboxStatus(SEAT, "m1"));
  expect(status).toMatchObject({ kind: "found", seat: SEAT, id: "m1" });
  const receipts = status.kind === "found" && status.answers.map((answer) => answer.receipt);
  const expected: string[] = ["accepted", "entering", "entered", "unconfirmed"];
  expect(receipts).toEqual(expected);
  expect(socket.receiptsOf("m1")).toEqual(expected);
  expect(status.kind === "found" && status.answers.at(-1)).toMatchObject({
    receipt: "unconfirmed",
    reason: "seat-gone",
  });
  expect(unwrap(await daemon.host.inboxStatus(SEAT, "never-sent"))).toEqual({
    kind: "refused",
    reason: "unknown-id",
  });
});

test("a pipe seat resolves by the Desktop session that started it, and another Desktop id does not", async () => {
  const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
    scriptFor: scriptOf([]),
    execPolicy: "any",
  });
  const desktop = await desktopSession({ daemon, workDir, transcriptHome }, PIPE_SESSION, DESKTOP_ID);
  world.onCleanup(() => {
    desktop.process.kill();
  });
  const inbox = await inboxOf(daemon, PIPE_SEAT);

  const resolved = unwrap(await daemon.host.resolveSession({ desktopId: DESKTOP_ID }));
  const again = unwrap(await daemon.host.resolveSession({ desktopId: DESKTOP_ID }));

  expect(resolved).toMatchObject({
    kind: "resolved",
    seat: PIPE_SEAT,
    io: "pipe",
    inbox,
    desktopId: DESKTOP_ID,
  });
  expect(resolved.kind === "resolved" && resolved.run > 0).toBe(true);
  expect(again.kind === "resolved" && resolved.kind === "resolved" && again.run === resolved.run).toBe(true);
  expect(unwrap(await daemon.host.resolveSession({ desktopId: OTHER_DESKTOP_ID }))).toEqual({
    kind: "refused",
    reason: "no-such-desktop-session",
    detail: undefined,
    seat: undefined,
  });
});
