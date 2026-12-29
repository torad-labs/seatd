import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { type AgyBox, createAgyBox } from "../src/composition/server-world/_agy-box-program.ts";
import { awaitValue } from "./_awaits.ts";
import { programSeatLauncher } from "./_claude-seat.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, bootDaemon, drive, makeHome, unwrap } from "./_harness.ts";
import { type Answer, connectInbox, type InboxSocket, untilReceipt } from "./_inbox-socket.ts";

/*
 * Messages and stops for agy in a terminal, through a real daemon and the seat's inbox socket. The PTY is a fake: a
 * program that takes keys as agy does (_agy-box-program.ts) and draws agy 1.6.4's recorded screens
 * (fixtures/agy-screens/README.md).
 */

const SCREENS = new URL("../../../fixtures/agy-screens/", import.meta.url);
const SEAT = "builder-a";
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ESCAPE = "\u001b";
const LIST_LINES = 60;
const LONG_WORDS = 400;
/** Under agy's fold limits of 1,000 characters and 15 lines, and more rows than its box shows. */
const SCROLLING_LINES = 14;
const SCROLLING_WIDTH = 70;
/** Longer than the inbox watches between two looks at a seat. */
const SOME_LOOKS_MS = 5000;
/** So short that nothing but the request itself moves the inbox before the test has its answer. */
const STILL_CLOCK_MS = 1;

const cleanups = createCleanups();
afterEach(cleanups.runAll);

interface Scene {
  readonly daemon: BootedDaemon;
  readonly program: AgyBox;
  readonly inbox: InboxSocket;
}

function screen(name: string): Promise<string> {
  return Bun.file(new URL(`${name}.txt`, SCREENS)).text();
}

/** A daemon with one agy seat at rest, and a connection to its inbox. */
async function agyScene(): Promise<Scene> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/agy`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/agy`]).exited;
  const idle = await screen("idle");
  const programs = new Map<string, AgyBox>();
  const daemon = await bootDaemon(home, {
    launcher: programSeatLauncher(programs, (terminal) => createAgyBox({ ...terminal, idle })),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "agy" }));
  const program = programs.get(SEAT);
  if (program === undefined) {
    throw new Error("the agy seat was never started");
  }
  const path = await awaitValue(
    daemon,
    async (): Promise<string | undefined> => unwrap(await daemon.host.list()).seats[0]?.inbox,
    { what: "the agy seat's inbox" },
  );
  return { daemon, program, inbox: await connectInbox(path) };
}

function answerTo(inbox: InboxSocket, id: string, receipt: string): Answer | undefined {
  return inbox.heard().find((answer) => answer.id === id && answer.receipt === receipt);
}

/** The answer to one stop: the first that was not heard before it. */
async function stop({ daemon, inbox }: Scene): Promise<string> {
  const before = inbox.heard().length;
  inbox.send({ stop: true });
  const answer = await awaitValue(
    daemon,
    () =>
      inbox
        .heard()
        .slice(before)
        .find((heard) => heard.stop === true),
    { what: "the stop's answer" },
  );
  return String(answer.reason ?? answer.receipt);
}

const QUESTION = { hold: "question-open", stop: "question-open", keys: [] };
const DRAFT = { hold: "draft-in-box", stop: "not-working", keys: [] };

/** Each screen on which a message must wait: why it waits, what a stop answers, and the keys agy got by both. */
const HELD: Readonly<
  Record<string, { readonly hold: string; readonly stop: string; readonly keys: readonly string[] }>
> = {
  permission: QUESTION,
  "permission-amend": QUESTION,
  question: QUESTION,
  "question-write-in": QUESTION,
  "folder-trust": QUESTION,
  help: QUESTION,
  "menu-agents": QUESTION,
  "menu-tasks": QUESTION,
  "menu-usage-cut": QUESTION,
  "list-focused": QUESTION,
  draft: DRAFT,
  "draft-folded": DRAFT,
  "draft-scrolled": DRAFT,
  "draft-completing": { hold: "box-not-shown", stop: "not-working", keys: [] },
  "shell-mode": DRAFT,
  interrupted: DRAFT,
  "working-draft": { hold: "draft-in-box", stop: "done", keys: [ESCAPE] },
};

test("a question, a menu and the person's own draft get no key: a message waits, and only a working turn is stopped", async () => {
  const scene = await agyScene();
  const { daemon, program, inbox } = scene;
  for (const [name, wanted] of Object.entries(HELD)) {
    const keysBefore = program.received().length;
    program.show(await screen(name));
    inbox.send({ id: name, text: "from the phone" });
    await untilReceipt(daemon, inbox, { id: name, receipt: "held" });
    const seen = {
      hold: answerTo(inbox, name, "held")?.reason,
      stop: await stop(scene),
      keys: program.received().slice(keysBefore),
    };
    inbox.send({ cancel: name });
    await untilReceipt(daemon, inbox, { id: name, receipt: "cancelled" });
    expect<unknown>(seen, name).toEqual(wanted);
  }
  expect(program.turns()).toEqual([]);
});

test("the submit verb types nothing on any of those screens either", async () => {
  const { daemon, program } = await agyScene();
  for (const name of Object.keys(HELD)) {
    program.show(await screen(name));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: SEAT, text: "typed" })));
    expect(receipt.isSubmitted, name).toBe(false);
    expect(program.received(), name).toEqual([]);
  }
});

test("a spinner that a tool printed above the resting box is no turn to stop", async () => {
  const scene = await agyScene();
  const idle = await screen("idle");
  scene.program.show(idle.replace("  hello\n", "⠋ Installing packages\n  hello\n"));
  expect(await stop(scene)).toBe("not-working");
  expect(scene.program.received()).toEqual([]);
});

describe("a message for agy", () => {
  test("arrives whole after one paste and one Enter, whatever its length and its last characters", async () => {
    const { daemon, program, inbox } = await agyScene();
    const texts = [
      "hello",
      Array.from({ length: LIST_LINES }, (_, index) => `${index}. a line of the list`).join("\n"),
      Array.from({ length: LONG_WORDS }, (_, index) => `w${index}`).join(" "),
      Array.from({ length: SCROLLING_LINES }, (_, index) => `${index} `.padEnd(SCROLLING_WIDTH, "row ")).join(
        "\n",
      ),
      "look at @READ",
      "a line that ends with a slash\\",
      "!ls is only text in a paste",
    ];
    for (const text of texts) {
      inbox.send({ id: text, text });
      await untilReceipt(daemon, inbox, { id: text, receipt: "entered" });
    }
    expect(program.received()).toEqual(texts.flatMap((text) => [`${PASTE_START}${text} ${PASTE_END}`, "\r"]));
    expect(program.turns()).toEqual(texts.map((text) => `${text} `));
  });

  test("goes in while agy works, with a message queued, a task under the box or the list beside it, and a stop is one Escape", async () => {
    const scene = await agyScene();
    const { daemon, program, inbox } = scene;
    for (const [name, wasIdle, stopped] of [
      ["working", false, "done"],
      ["working-queued", false, "done"],
      ["working-task", false, "done"],
      ["list-beside", true, "not-working"],
      ["idle-task", true, "not-working"],
      ["idle", true, "not-working"],
    ] as const) {
      program.rest(await screen(name));
      inbox.send({ id: name, text: name });
      await untilReceipt(daemon, inbox, { id: name, receipt: "entered" });
      expect(answerTo(inbox, name, "entered"), name).toMatchObject({ seatWasIdle: wasIdle });
      const keysBefore = program.received().length;
      expect(await stop(scene), name).toBe(stopped);
      expect(program.received().slice(keysBefore), name).toEqual([ESCAPE].slice(Number(wasIdle)));
    }
  });
});

async function cancelBeforeDispatch(inbox: InboxSocket, id: string): Promise<void> {
  // Put cancel on the socket before the clear-frame dispatch. Pending supplies a round trip even
  // when erasure itself needs the clock to advance.
  const heard = inbox.nextAnswer();
  inbox.send({ cancel: id });
  inbox.send({ pending: true });
  await heard;
}

describe("a message for agy that a question meets", () => {
  test("as it is typed is not typed again: it goes once the question closes, or is erased", async () => {
    const { daemon, program, inbox } = await agyScene();
    const long = "word ".repeat(LONG_WORDS).trim();
    const question = await screen("permission");
    const idle = await screen("idle");
    for (const [id, cancelled] of [
      ["goes", false],
      ["erased", true],
    ] as const) {
      program.openOnPaste(question);
      inbox.send({ id, text: long });
      await untilReceipt(daemon, inbox, { id, receipt: "held" });
      program.rest(idle);
      if (cancelled) {
        await cancelBeforeDispatch(inbox, id);
      }
      await untilReceipt(daemon, inbox, {
        id,
        receipt: { goes: "entered", erased: "cancelled" }[id],
        clockSliceMs: STILL_CLOCK_MS,
      });
    }
    expect(answerTo(inbox, "erased", "cancelled")).toMatchObject({ left: "none" });
    expect(program.box()).toBe("");
    expect(program.turns()).toEqual([`${long} `]);
    expect(program.received().filter((keys) => keys.startsWith(PASTE_START))).toHaveLength(2);
  });

  test("after agy took it is not called returned, though it stands above the question drawn like the box", async () => {
    const { daemon, program, inbox } = await agyScene();
    const text = "Use your ask question tool to ask me: tea or coffee? with those two choices.";
    program.rest(await screen("working"));
    inbox.send({ id: "ask", text });
    await untilReceipt(daemon, inbox, { id: "ask", receipt: "entered" });
    program.show(await screen("question"));
    // The inbox keeps looking at the seat while the question stands there.
    const from = daemon.root.clock.now();
    await awaitValue(daemon, () => daemon.root.clock.now() - from > SOME_LOOKS_MS || undefined, {
      what: "some looks at the question",
    });
    program.rest(await screen("idle"));
    await untilReceipt(daemon, inbox, { id: "ask", receipt: "settled" });
    expect(inbox.receiptsOf("ask")).toEqual(["accepted", "entering", "entered", "settled"]);
  });

  test("that agy moves back into its box after a stop is called returned, also when the box scrolls it", async () => {
    const { daemon, program, inbox } = await agyScene();
    const long = Array.from({ length: LONG_WORDS }, (_, index) => `w${index}`).join(" ");
    program.rest(await screen("working"));
    inbox.send({ id: "back", text: long });
    await untilReceipt(daemon, inbox, { id: "back", receipt: "entered" });
    program.moveBack(await screen("idle"));
    await untilReceipt(daemon, inbox, { id: "back", receipt: "returned" });
    expect(program.box()).toBe(`${long} `);
  });
});
