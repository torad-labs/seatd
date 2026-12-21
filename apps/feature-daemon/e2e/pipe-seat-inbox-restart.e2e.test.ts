import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { type Answer, connectInbox, type InboxSocket, untilReceipt } from "./_inbox-socket.ts";
import { absolute, memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { desktopSession, linesRead } from "./_pipe-desktop.ts";

/*
 * A person's message to a Claude Desktop Code session is held in the session's queue while a turn runs, and seatd
 * restarts before the turn ends. The session's `seatd-pipe` and program outlive the daemon, so the message is still
 * the program's: when the turn ends it begins a turn of its own. The new daemon reads that from the transcript and
 * answers `entered`, and the line is never handed to the program again.
 */

const SESSION = "5e55a0f0-0000-4000-8000-000000000031";
const WORDS = "Deploy once the tests pass, then tell me";
const ID = "held-across-restart";
const START_TURN = '{"type":"stand_in","do":"startTurn"}';
const END_TURN = '{"type":"stand_in","do":"endTurn"}';
const FINALS = ["entered", "settled", "uncertain", "unconfirmed", "cancelled", "refused"];

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

/** The inbox path the pipe seat's `list` row shows, once the daemon's look has made the socket. */
function inboxOf(daemon: BootedDaemon): Promise<string> {
  return awaitValue(
    daemon,
    async (): Promise<string | undefined> =>
      unwrap(await daemon.host.list()).seats.find((row) => row.seat === "desk" && row.isPipe)?.inbox,
    { what: "the inbox of the pipe seat" },
  );
}

async function connected(daemon: BootedDaemon): Promise<InboxSocket> {
  const inbox = await connectInbox(await inboxOf(daemon));
  cleanups.add(() => inbox.close());
  return inbox;
}

/** The first answer about the message that ends its wait, as the daemon's clock moves on. */
function firstFinal(daemon: BootedDaemon, inbox: InboxSocket): Promise<Answer> {
  return awaitValue(
    daemon,
    (): Answer | undefined =>
      inbox.heard().find((answer) => answer.id === ID && FINALS.includes(String(answer.receipt))),
    { what: `a final answer for ${ID}` },
  );
}

test(
  "a message the session held is answered entered after a seatd restart, and goes in once",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const transcriptHome = `${home.dir}/harness-home`;
    const workDir = `${home.dir}/work`;
    await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
    const options = { transcriptHomeDir: absolute(transcriptHome) };
    const first = await rig.bootOver(home, holder, options);
    const desktop = await desktopSession({ daemon: first, workDir, transcriptHome }, SESSION);
    cleanups.add(() => {
      desktop.process.kill();
    });
    const sender = await connected(first);
    await desktop.write(START_TURN);
    sender.send({ id: ID, text: WORDS, from: "chat-app" });
    await untilReceipt(first, sender, { id: ID, receipt: "held" });

    await first.stop();
    const second = await rig.bootOver(home, holder, options);
    const following = await connected(second);
    following.send({ status: ID });
    await desktop.write(END_TURN);

    expect(await firstFinal(second, following)).toMatchObject({ receipt: "entered" });
    await untilReceipt(second, following, { id: ID, receipt: "settled" });
    expect(following.receiptsOf(ID)).not.toContain("uncertain");
    const { stdout } = await desktop.end();
    const taken = linesRead(stdout).filter(
      (line) => line.type === "user" && JSON.stringify(line).includes(WORDS),
    );
    expect(taken).toHaveLength(1);
  },
  LONG_TEST_TIMEOUT_MS,
);
