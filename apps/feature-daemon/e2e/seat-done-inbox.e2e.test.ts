import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import { awaitValue } from "./_awaits.ts";
import { claudeSeatLauncher } from "./_claude-seat.ts";
import { createCleanups } from "./_cleanups.ts";
import { bootDaemon, makeHome, refusalOf, unwrap } from "./_harness.ts";
import { connectInbox, untilReceipt } from "./_inbox-socket.ts";

/**
 * The latest input accepted for a run, from any path, defines its current work: a turn the seat's inbox accepts after
 * a message with a work id clears that work, so a late Done for it is refused, saying why. Only the PTY is a fake: a
 * Claude-like prompt box draws in the seat's terminal and takes Enter as a turn.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const SEAT = "builder-a";

test("an inbox turn accepted after a message with a work id clears that work, and a late Done for it says why", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const daemon = await bootDaemon(home, { launcher: claudeSeatLauncher(new Map<string, ClaudeBox>()) });
  cleanups.add(async () => {
    await daemon.stop();
  });
  const { token } = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "claude" }));
  const asSeat = await daemon.connect(token);
  cleanups.add(() => {
    asSeat.close();
  });
  unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "build the parser", workId: "task-1" }));
  expect(unwrap(await daemon.host.result({ seat: SEAT }))).toMatchObject({
    state: "running",
    workId: "task-1",
  });

  const inbox = await awaitValue(
    daemon,
    async () => unwrap(await daemon.host.list()).seats.find((row) => row.seat === SEAT)?.inbox,
    { what: "the seat's inbox" },
  );
  const socket = await connectInbox(inbox);
  cleanups.add(() => {
    socket.close();
  });
  socket.send({ id: "turn-1", text: "stop that and review the lexer instead" });
  await untilReceipt(daemon, socket, { id: "turn-1", receipt: "accepted" });

  const now = unwrap(await daemon.host.result({ seat: SEAT }));
  expect(now).toMatchObject({ state: "running" });
  expect("workId" in now && now.workId !== undefined).toBe(false);
  expect(
    refusalOf(await asSeat.done({ result: "the parser is built", workId: "task-1" })).reason,
  ).toStartWith("work-superseded:");
});
