import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";
import { connectInbox, type InboxSocket, untilReceipt } from "./_inbox-socket.ts";
import {
  type DesktopSession,
  desktopInbox,
  desktopSession,
  linesRead,
  startDesktopTurn,
} from "./_pipe-desktop.ts";

/*
 * Two things a bridge does on a Claude Desktop Code session besides sending words, through the real launcher and
 * daemon: it stops one background task while the turn goes on, and it sends `/compact`, which the session runs itself
 * for minutes and records only at its end. On December 25, 2026 seatd called such a running `/compact` held, a Send
 * now on it interrupted the compaction, and the only stop there was ended every task along with the turn.
 */

const SESSION = "5e55a0f0-0000-4000-8000-000000000014";
const DESKTOP_ID = "local_5e55a0f0-0000-4000-8000-000000000014";
const TASK = "b1d5ag194";
const END_TURN = '{"type":"stand_in","do":"endTurn"}';
/** What a stop the session never answered comes to: which of the two depends on what the daemon sees first. */
const NEVER_ANSWERED = /^(?:seat-gone|task-stop-unconfirmed)$/u;

const world = createFleetWorld();
afterEach(world.runAll);

interface Scene {
  readonly daemon: FleetDaemon;
  readonly desktop: DesktopSession;
  readonly inbox: InboxSocket;
}

async function bootScene(): Promise<Scene> {
  const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
    scriptFor: scriptOf([]),
    execPolicy: "any",
  });
  const desktop = await desktopSession({ daemon, workDir, transcriptHome }, SESSION, DESKTOP_ID);
  world.onCleanup(() => {
    desktop.process.kill();
  });
  const inbox = await connectInbox(await desktopInbox(daemon));
  world.onCleanup(() => inbox.close());
  return { daemon, desktop, inbox };
}

/** A session in a turn of Desktop's own with one background task, asked to stop it, and what the inbox answered. */
async function stoppedTask(
  onStop: "stop" | "refuse" | "exit",
): Promise<{ readonly scene: Scene; readonly answer: unknown }> {
  const scene = await bootScene();
  await scene.desktop.write(`{"type":"stand_in","do":"runTask","id":"${TASK}","onStop":"${onStop}"}`);
  await startDesktopTurn(scene.daemon, scene.desktop);
  scene.inbox.send({ stopTask: TASK });
  const answer = await awaitValue(
    scene.daemon,
    () => scene.inbox.heard().find((heard) => heard.stopTask === TASK),
    { what: "the stop answered" },
  );
  return { scene, answer };
}

/** What Desktop was told that answers a request of seatd's. */
function answersToSeatd(stdout: string): readonly string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith('{"type":"control_response"') && line.includes('"seatd-'));
}

test(
  "a task stops while the turn goes on, and Desktop sees the task end but no answer it did not ask for",
  async () => {
    const { scene, answer } = await stoppedTask("stop");
    expect(answer).toEqual({ stopTask: TASK, receipt: "done" });

    const { code, stdout } = await scene.desktop.end();
    expect(code).toBe(0);
    const asked = linesRead(stdout).filter((line) => line.type === "control_request");
    expect(JSON.stringify(asked.at(-1))).toContain(`"request":{"subtype":"stop_task","task_id":"${TASK}"}`);
    expect(JSON.stringify(asked)).not.toContain('"interrupt"');
    expect(stdout).toContain('"subtype":"task_notification"');
    expect(answersToSeatd(stdout)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a session that refuses to stop the task is quoted, and Desktop is not told of the refusal",
  async () => {
    const { scene, answer } = await stoppedTask("refuse");
    expect(answer).toEqual({
      stopTask: TASK,
      receipt: "refused",
      reason: "task-refused",
      detail: `Task ${TASK} cannot be stopped`,
    });
    const { stdout } = await scene.desktop.end();
    expect(answersToSeatd(stdout)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a session that ends before it answers is never said to have refused the stop",
  async () => {
    const { scene, answer } = await stoppedTask("exit");
    expect(answer).toMatchObject({
      stopTask: TASK,
      receipt: "refused",
      reason: expect.stringMatching(NEVER_ANSWERED),
    });
    const { stdout } = await scene.desktop.end();
    expect(answersToSeatd(stdout)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a /compact to an idle session is entered while it runs, a message behind it is held, and a Send now on it is refused",
  async () => {
    const { daemon, desktop, inbox } = await bootScene();
    inbox.send({ id: "compact", text: "/compact", from: "chat-app" });
    await untilReceipt(daemon, inbox, { id: "compact", receipt: "settled" });
    expect(inbox.receiptsOf("compact")).toEqual(["accepted", "entering", "entered", "settled"]);

    inbox.send({ id: "next", text: "and then the docs", from: "chat-app" });
    await untilReceipt(daemon, inbox, { id: "next", receipt: "held", clockSliceMs: 1 });
    inbox.send({ now: "compact" });
    const refused = await awaitValue(daemon, () => inbox.heard().find((heard) => heard.now === "compact"), {
      what: "the Send now answered",
    });
    expect(refused).toEqual({ now: "compact", receipt: "refused", reason: "already-entered" });

    await desktop.write(END_TURN);
    await untilReceipt(daemon, inbox, { id: "next", receipt: "settled" });
    expect(inbox.receiptsOf("next")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    const { stdout } = await desktop.end();
    expect(JSON.stringify(linesRead(stdout))).not.toContain("cancel_async_message");
  },
  LONG_TEST_TIMEOUT_MS,
);
