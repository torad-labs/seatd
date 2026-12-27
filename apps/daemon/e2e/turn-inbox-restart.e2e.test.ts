import { expect, test } from "bun:test";
import { type HolderActivityRig, holderActivityRig, until, unwrap } from "./_holder-activity-rig.ts";
import { connectInbox, type InboxSocket } from "./_inbox-socket.ts";
import { isRunning } from "./_real-holder.ts";

const SEAT = "inbox-run";
const ID = "kept-note";
const TEXT = "Continue after the daemon restart.";
const DRAFT_LENGTH: number = "unfinished draft".length;
const BOX = `${import.meta.dir}/_durable-inbox-box.ts`;
/** How long the seat is given to answer with its screen once the turn never came, well inside the case's limit. */
const SCREEN_WAIT_MS = 2000;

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

function tell(isSo: boolean, yes: string, no: string): string {
  if (isSo) {
    return yes;
  }
  return no;
}

/**
 * What the seat and the program's own files show when no turn was written. The seat is asked with a bound of its
 * own, because a daemon that is up but not answering would otherwise hold this past the case's limit and replace
 * the account below with Bun's own timeout.
 */
async function sceneOf(rig: HolderActivityRig, box: number, path: string): Promise<string> {
  const said = [
    tell(await Bun.file(path).exists(), "the list is there now", "the list is still absent"),
    tell(
      await Bun.file(`${path}.next`).exists(),
      "the file it moves is waiting",
      "nothing waits to be moved",
    ),
    tell(await isRunning(box), "the program is running", "the program has gone"),
  ].join(", ");
  const screen = await Promise.race([rig.host.readScreen(SEAT), Bun.sleep(SCREEN_WAIT_MS)]);
  if (screen === undefined) {
    return `${said}; the daemon did not answer in time to show the seat`;
  }
  if (screen.ok && "frame" in screen.value) {
    return `${said}; the seat's screen was:\n${screen.value.frame}`;
  }
  return `${said}; the seat answered ${JSON.stringify(screen)}`;
}

/** What the program wrote, or, if it wrote nothing in time, what the seat and its files say instead. */
async function submittedTurn(rig: HolderActivityRig, box: number): Promise<string> {
  const path = `${rig.home}/work/inbox-turns.json`;
  try {
    return await until(async () => {
      // Each poll opens the path again. A `Bun.file` handle keeps what its first stat said, so one taken before
      // the program wrote the list reads it as empty from then on, however often it is read (oven-sh/bun#39763,
      // still so on the pinned Bun 1.4.5). Only a whole list is taken, as `_fleet-recovery.ts` takes it.
      const turns = Bun.file(path);
      if (await turns.exists()) {
        const written = await turns.text();
        if (written.endsWith("]")) {
          return written;
        }
      }
    }, "the PTY program's submitted turn");
  } catch (error: unknown) {
    throw new Error(`the program wrote no turn; ${await sceneOf(rig, box, path)}`, { cause: error });
  }
}

test.each(["SIGTERM", "SIGKILL"] as const)("a waiting turn survives daemon exit by %s", async (signal) => {
  const rig = await holderActivityRig();
  try {
    const box = await launchBox(rig);
    const before = await resolved(rig);
    const sender = await connectInbox(before.inbox);
    sender.send({ id: ID, text: TEXT, from: "claimed-sender" });
    await held(sender);

    const exit = await rig.stopDaemon(signal);
    expect(exit === 0).toBe(signal === "SIGTERM");
    expect(sender.receiptsOf(ID).filter((receipt) => receipt !== "held")).toEqual(["accepted"]);
    expect(sender.heard().at(-1)).toMatchObject({ id: ID, receipt: "held", reason: "draft-in-box" });
    await rig.restart();

    const after = await resolved(rig);
    expect(after.run).toBe(before.run);
    const following = await connectInbox(after.inbox);
    following.send({ id: ID, text: TEXT, from: "other-label" });
    await held(following);
    expect(following.heard()[0]).toEqual(sender.heard()[0]);
    expect(following.heard()[0]).toMatchObject({
      id: ID,
      receipt: "accepted",
      durable: true,
      from: "claimed-sender",
    });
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
    const taken = await submittedTurn(rig, box);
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
