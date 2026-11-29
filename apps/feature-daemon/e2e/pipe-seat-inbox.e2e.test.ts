import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { scriptOf, unwrap } from "./_harness.ts";
import { connectInbox, type InboxSocket, untilReceipt } from "./_inbox-socket.ts";
import {
  type DesktopSession,
  desktopSession,
  linesRead,
  linesReadAt,
  transcriptRecords,
} from "./_pipe-desktop.ts";

/*
 * A Claude Desktop Code session's inbox (34-seat-inbox.md section 14), as an app's bridge uses it: the pipe seat
 * lists an inbox socket, a message goes into the session as Desktop's own message line under a uuid seatd gives it,
 * Claude Code holds it while a turn runs, and cancel and Send now are Desktop's own requests. The session is a
 * stand-in that keeps its queue and transcript as Claude Code 2.1.328 does (_pipe-claude.ts); seatd reads only the
 * transcript, never the session's output, which is Desktop's (November 21, 2026: Send now and Cancel on a
 * message a person sends while a session is mid-turn, working like the Claude Code app does it).
 */

const SESSION = "5e55a0f0-0000-4000-8000-000000000002";
const WORDS = "Ship it tonight, then tell me when it's live on the box";
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** seatd's request ids start `seatd-`, which none of Desktop's can. */
const SEATD_REQUEST = /^\{"type":"control_request","request_id":"seatd-[^"]+"/u;
const START_TURN = '{"type":"stand_in","do":"startTurn"}';
const TOOL_STEP = '{"type":"stand_in","do":"toolStep"}';
const END_TURN = '{"type":"stand_in","do":"endTurn"}';
const BASH = "toolu-e2e-long-bash";
const RUN_BASH = `{"type":"stand_in","do":"runTool","id":"${BASH}","name":"Bash"}`;
/** Claude's cancelSettleMs: a Send now that waited it out would take at least this long. */
const SETTLE_MS = 2000;

const world = createFleetWorld();
afterEach(world.runAll);

interface Scene {
  readonly daemon: FleetDaemon;
  readonly desktop: DesktopSession;
  readonly inbox: InboxSocket;
}

/** The inbox path the pipe seat's `list` row shows, once the daemon's look has made the socket. */
function inboxOf(daemon: FleetDaemon): Promise<string> {
  return awaitValue(
    daemon,
    async (): Promise<string | undefined> => {
      const listed = unwrap(await daemon.host.list());
      return listed.seats.find((row) => row.seat === "desk")?.inbox;
    },
    { what: "the inbox of the pipe seat" },
  );
}

async function bootScene(): Promise<Scene> {
  const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
    scriptFor: scriptOf([]),
    execPolicy: "any",
  });
  const desktop = await desktopSession({ daemon, workDir, transcriptHome }, SESSION);
  world.onCleanup(() => {
    desktop.process.kill();
  });
  const inbox = await connectInbox(await inboxOf(daemon));
  world.onCleanup(() => inbox.close());
  return { daemon, desktop, inbox };
}

/** The message lines the session read, in order. */
function messageLines(stdout: string): readonly Readonly<Record<string, unknown>>[] {
  return linesRead(stdout).filter((line) => line.type === "user");
}

async function userRecordsWithWords(path: string): Promise<number> {
  const records = await transcriptRecords(path);
  return records.filter((record) => record.type === "user" && JSON.stringify(record).includes(WORDS)).length;
}

/**
 * Sends the words under a new id until one goes in: until the seat's launcher first asks for input, a line has nowhere
 * to go and its message is refused, as the bridge would see it, and answers under an id stay that id's.
 */
async function sendWhenTaken(scene: Scene, words: string): Promise<string> {
  let attempt = 0;
  return await awaitValue(
    scene.daemon,
    (): string | undefined => {
      const id = `m${attempt}`;
      const receipts = scene.inbox.receiptsOf(id);
      if (receipts.includes("entered") || receipts.includes("held")) {
        return id;
      }
      if (attempt === 0 || receipts.includes("refused")) {
        attempt += 1;
        scene.inbox.send({ id: `m${attempt}`, text: words, from: "chat-app" });
      }
      return undefined;
    },
    { what: "a message taken by the session" },
  );
}

/** A session running a turn of Desktop's own, with the words sent and held in its queue. */
async function heldScene(): Promise<{ readonly scene: Scene; readonly id: string }> {
  const scene = await bootScene();
  await scene.desktop.write(START_TURN);
  const id = await sendWhenTaken(scene, WORDS);
  await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "held" });
  return { scene, id };
}

test(
  "a message to an idle Desktop session goes in as Desktop's message line under a uuid, and is entered and settled",
  async () => {
    const scene = await bootScene();

    const id = await sendWhenTaken(scene, WORDS);
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "settled" });

    expect(scene.inbox.receiptsOf(id)).toEqual(["accepted", "entering", "entered", "settled"]);
    expect(scene.inbox.heard()).toContainEqual({ id, receipt: "entered", seatWasIdle: true });
    const { code, stdout } = await scene.desktop.end();
    expect(code).toBe(0);
    const [line] = messageLines(stdout);
    expect(line).toMatchObject({ type: "user", message: { role: "user", content: WORDS }, priority: "next" });
    expect(String(line?.uuid)).toMatch(UUID_SHAPE);
    expect(await userRecordsWithWords(scene.desktop.transcript)).toBe(1);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "mid-turn the message is held, pending lists it, the turn's tool step takes it in, and a cancel then is too late",
  async () => {
    const { scene, id } = await heldScene();
    expect(scene.inbox.heard()).toContainEqual(
      expect.objectContaining({ id, receipt: "held", reason: "queued-mid-turn" }),
    );
    const other = await connectInbox(await inboxOf(scene.daemon));
    world.onCleanup(() => other.close());
    other.send({ pending: true });
    await awaitValue(scene.daemon, () => other.heard().find((answer) => answer.pending === true), {
      what: "pending answered",
    });
    expect(other.heard()).toContainEqual({ pending: true, receipt: "done", count: 1 });

    await scene.desktop.write(TOOL_STEP);
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "settled" });
    scene.inbox.send({ cancel: id });
    const refused = await awaitValue(
      scene.daemon,
      () => scene.inbox.heard().find((answer) => answer.cancel === id),
      {
        what: "the cancel answered",
      },
    );

    expect(scene.inbox.heard()).toContainEqual({ id, receipt: "entered", seatWasIdle: false });
    expect(refused).toEqual({ cancel: id, receipt: "refused", reason: "already-entered" });
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "cancel of a held message writes Desktop's cancel_async_message for its uuid, and the session never runs it",
  async () => {
    const { scene, id } = await heldScene();

    scene.inbox.send({ cancel: id });
    const answered = await awaitValue(
      scene.daemon,
      () => scene.inbox.heard().find((answer) => answer.cancel === id),
      {
        what: "the cancel answered",
      },
    );
    await scene.desktop.write(END_TURN);

    expect(answered).toEqual({ cancel: id, receipt: "done" });
    expect(scene.inbox.heard()).toContainEqual({ id, receipt: "cancelled", left: "dropped" });
    const { stdout } = await scene.desktop.end();
    const read = linesRead(stdout);
    const [message] = messageLines(stdout);
    const cancel = read.find(
      (line) => line.type === "control_request" && JSON.stringify(line).includes("cancel_async"),
    );
    expect(JSON.stringify(cancel)).toMatch(SEATD_REQUEST);
    expect(JSON.stringify(cancel)).toContain(
      `"request":{"subtype":"cancel_async_message","message_uuid":"${String(message?.uuid)}"}`,
    );
    expect(await userRecordsWithWords(scene.desktop.transcript)).toBe(0);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "Send now of a held message takes it back and sends it again at priority now under a new uuid, and it runs once",
  async () => {
    const { scene, id } = await heldScene();

    scene.inbox.send({ now: id });
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "settled" });

    expect(scene.inbox.heard()).toContainEqual({ now: id, receipt: "done" });
    expect(scene.inbox.receiptsOf(id)).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    await scene.desktop.write(END_TURN);
    const { stdout } = await scene.desktop.end();
    const [first, again] = messageLines(stdout);
    expect(first).toMatchObject({ priority: "next" });
    expect(again).toMatchObject({ priority: "now", message: { content: WORDS } });
    expect(again?.uuid).not.toBe(first?.uuid);
    expect(await userRecordsWithWords(scene.desktop.transcript)).toBe(1);
  },
  LONG_TEST_TIMEOUT_MS,
);

/** When a record was written, from the timestamp the session wrote on it. */
function writtenAt(record: Readonly<Record<string, unknown>> | undefined): number {
  return Date.parse(String(record?.timestamp));
}

/**
 * The waits of a Send now, in ms, as the session read and wrote them: from its dequeue on the cancel to reading the
 * line sent again, from that line to the turn on the message, and from the tap to that turn.
 */
function nowWaits(
  session: { readonly stdout: string; readonly records: readonly Readonly<Record<string, unknown>>[] },
  tapped: number,
): Readonly<Record<string, number>> {
  const read = linesReadAt(session.stdout);
  const atOf = (says: string): number =>
    read.find((entry) => JSON.stringify(entry.line).includes(says))?.at ?? Number.NaN;
  const cancelAt = atOf("cancel_async_message");
  const resentAt = atOf('"priority":"now"');
  const dequeueAt = writtenAt(
    session.records.find((record) => record.operation === "dequeue" && writtenAt(record) >= cancelAt),
  );
  const ranAt = writtenAt(
    session.records.find((record) => record.type === "user" && JSON.stringify(record).includes(WORDS)),
  );
  return { dequeueToResend: resentAt - dequeueAt, resendToRun: ranAt - resentAt, tapToRun: ranAt - tapped };
}

test(
  "Send now while a Bash runs re-sends on the session's dequeue and moves the Bash to the background, as Desktop does",
  async () => {
    const { scene, id } = await heldScene();
    await scene.desktop.write(RUN_BASH);
    await awaitValue(
      scene.daemon,
      async (): Promise<true | undefined> => {
        const records = await transcriptRecords(scene.desktop.transcript);
        return records.some((record) => JSON.stringify(record).includes(BASH)) || undefined;
      },
      { what: "the Bash running in the turn" },
    );

    const tapped = Date.now();
    scene.inbox.send({ now: id });
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "settled" });
    const { stdout } = await scene.desktop.end();
    const records = await transcriptRecords(scene.desktop.transcript);
    const waits = nowWaits({ stdout, records }, tapped);

    expect(scene.inbox.heard()).toContainEqual({ now: id, receipt: "done" });
    // The tap measured on November 21, 2026 waited 2.3 s from the dequeue to the line sent again, then 5 s for Claude
    // Code to interrupt the Bash.
    expect(waits.dequeueToResend).toBeLessThan(SETTLE_MS);
    expect(waits.resendToRun).toBeLessThan(SETTLE_MS);
    expect(waits.tapToRun).toBeLessThan(SETTLE_MS);
    const detach = linesRead(stdout).find((line) => JSON.stringify(line).includes("background_tasks"));
    expect(JSON.stringify(detach)).toMatch(SEATD_REQUEST);
    expect(JSON.stringify(detach)).toContain(
      `"request":{"subtype":"background_tasks","tool_use_id":"${BASH}"}`,
    );
    const results = records.filter((record) => JSON.stringify(record).includes(`"tool_use_id":"${BASH}"`));
    expect(results.map((record) => JSON.stringify(record))).toEqual([
      expect.stringContaining("moved to the background"),
    ]);
    expect(await userRecordsWithWords(scene.desktop.transcript)).toBe(1);
  },
  LONG_TEST_TIMEOUT_MS,
);
