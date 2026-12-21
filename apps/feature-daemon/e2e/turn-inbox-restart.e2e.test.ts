import { expect, test } from "bun:test";
import { type HolderActivityRig, holderActivityRig, until, unwrap } from "./_holder-activity-rig.ts";
import { connectInbox, type InboxSocket } from "./_inbox-socket.ts";
import { isRunning } from "./_real-holder.ts";

const SEAT = "inbox-run";
const ID = "kept-note";
const TEXT = "Continue after the daemon restart.";
const DRAFT_LENGTH: number = "unfinished draft".length;
const BOX = `${import.meta.dir}/_durable-inbox-box.ts`;
/** Within the case's own 30 s limit, with room for the program's write after a restart on a loaded runner. */
const TURN_WAIT_MS = 20_000;

async function launchBox(rig: HolderActivityRig): Promise<number> {
  const provider = `${rig.home}/work/claude`;
  await Bun.write(provider, `#!/bin/sh\nexec "${process.execPath}" "${BOX}"\n`);
  const chmod = Bun.spawn(["chmod", "700", provider]);
  if ((await chmod.exited) !== 0) {
    throw new Error("Could not make the box launcher executable");
  }
  const spawned = unwrap(await rig.host.spawn({ seat: SEAT, provider, workDir: `${rig.home}/work` }));
  return spawned.pid;
}

async function resolved(rig: HolderActivityRig): Promise<{ readonly run: number; readonly inbox: string }> {
  return await until(async () => {
    const result = await rig.host.resolveSession({ seat: SEAT });
    if (result.ok && result.value.kind === "resolved") {
      return result.value;
    }
  }, "the running seat and its inbox");
}

async function held(socket: InboxSocket): Promise<void> {
  await until(
    (): Promise<true | undefined> =>
      Promise.resolve(
        socket.heard().some((answer) => answer.id === ID && answer.reason === "draft-in-box") || undefined,
      ),
    "the draft hold",
  );
}

/** What the program wrote, or, if it wrote nothing in time, its screen, which says whether the turn reached it. */
async function submittedTurn(rig: HolderActivityRig): Promise<string> {
  try {
    return await until(
      async () => {
        // The list is moved into place, so each poll opens the path again: a handle taken before the move reads
        // the file the move replaced. Only a whole list is taken, as `_fleet-recovery.ts` takes it, since a read
        // has come back empty on a check machine.
        const turns = Bun.file(`${rig.home}/work/inbox-turns.json`);
        if (await turns.exists()) {
          const written = await turns.text();
          if (written.endsWith("]")) {
            return written;
          }
        }
      },
      "the PTY program's submitted turn",
      TURN_WAIT_MS,
    );
  } catch (error: unknown) {
    const screen = await rig.host.readScreen(SEAT);
    let shown = JSON.stringify(screen);
    if (screen.ok && "frame" in screen.value) {
      shown = screen.value.frame;
    }
    throw new Error(`the program wrote no turn; the seat's screen was:\n${shown}`, { cause: error });
  }
}

test.each(["SIGTERM", "SIGKILL"] as const)("a waiting turn survives daemon exit by %s", async (signal) => {
  const rig = await holderActivityRig();
  try {
    await launchBox(rig);
    const before = await resolved(rig);
    const sender = await connectInbox(before.inbox);
    sender.send({ id: ID, text: TEXT });
    await held(sender);

    const exit = await rig.stopDaemon(signal);
    expect(exit === 0).toBe(signal === "SIGTERM");
    expect(sender.receiptsOf(ID).filter((receipt) => receipt !== "held")).toEqual(["accepted"]);
    expect(sender.heard().at(-1)).toMatchObject({ id: ID, receipt: "held", reason: "draft-in-box" });
    await rig.restart();

    const after = await resolved(rig);
    expect(after.run).toBe(before.run);
    const following = await connectInbox(after.inbox);
    following.send({ status: ID });
    await held(following);
    expect(following.heard()[0]).toMatchObject({ id: ID, receipt: "accepted", durable: true });
    expect(following.receiptsOf(ID)).toEqual(["accepted", "held"]);
    expect(unwrap(await rig.host.inboxStatus(SEAT, ID))).toMatchObject({
      kind: "found",
      sent: { text: TEXT },
    });

    unwrap(await rig.host.write({ seat: SEAT, bytes: "\x7f".repeat(DRAFT_LENGTH) }));
    await until(
      (): Promise<true | undefined> =>
        Promise.resolve(following.receiptsOf(ID).includes("entered") || undefined),
      "the recovered turn to enter",
    );
    // The list is moved into place, so each poll opens the path again: a handle taken before the move reads the
    // file the move replaced. Only a whole list is taken, as `_fleet-recovery.ts` takes it, since a read has come
    // back empty on a check machine. The wait is longer than the rig's usual one because the program writes only
    // once the holder has carried the daemon's keystrokes across the restart, which a loaded macOS runner has taken
    // past ten seconds to do.
    const taken = await submittedTurn(rig);
    expect(JSON.parse(taken)).toEqual([TEXT]);
    following.close();
  } finally {
    await rig.close();
  }
});

test("a waiting turn refuses seat-gone if the held process exits while seatd is down", async () => {
  const rig = await holderActivityRig();
  try {
    const pid = await launchBox(rig);
    const before = await resolved(rig);
    const sender = await connectInbox(before.inbox);
    sender.send({ id: ID, text: TEXT });
    await held(sender);
    expect(await rig.stopDaemon("SIGTERM")).toBe(0);
    process.kill(pid, "SIGKILL");
    await until(async () => !(await isRunning(pid)) || undefined, "the held process to exit");

    await rig.restart();
    const ended = await until(async () => {
      const result = await rig.host.inboxStatus(SEAT, ID);
      if (result.ok && result.value.kind === "found" && result.value.answers.at(-1)?.receipt === "refused") {
        return result.value;
      }
    }, "the old run to finish its waiting row");
    expect(ended.answers.at(-1)).toMatchObject({ id: ID, receipt: "refused", reason: "seat-gone" });
    expect(ended.sent).toBeUndefined();

    await launchBox(rig);
    const after = await resolved(rig);
    expect(after.run).not.toBe(before.run);
    const next = await connectInbox(after.inbox);
    next.send({ pending: true });
    await until(
      (): Promise<true | undefined> =>
        Promise.resolve(next.heard().some((answer) => answer.pending === true) || undefined),
      "the new run's queue snapshot",
    );
    expect(next.heard()).toEqual([{ pending: true, receipt: "done", count: 0 }]);
    next.close();
  } finally {
    await rig.close();
  }
});
