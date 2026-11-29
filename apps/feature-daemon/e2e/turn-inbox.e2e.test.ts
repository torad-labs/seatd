import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import type { ClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import { awaitValue } from "./_awaits.ts";
import { claudeSeatLauncher } from "./_claude-seat.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, bootDaemon, makeHome, unwrap } from "./_harness.ts";
import { connectInbox, type InboxSocket, untilReceipt } from "./_inbox-socket.ts";

/*
 * The turn inbox through a real daemon: <root>/inbox/<seat>.sock is a real unix socket, a program writes one JSON
 * line and reads the answers on it, and the words arrive in the seat's terminal as the owner's own turn. Only the PTY
 * is a fake: a Claude-like prompt box (_claude-box-program.ts) draws in each seat's terminal, folds a long paste,
 * and takes Enter as a turn.
 */

const OWNER_ONLY_FOLDER = 0o700;
const OWNER_ONLY_SOCKET = 0o600;
const PERMISSION_MODULUS = 0o1000;
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
/** What a message that goes straight in is answered, before its watch ends. */
const ENTERED_FOLLOW = ["accepted", "entering", "entered"];
const TWO_LINES = "first line\nsecond line";
const FOUR_LINES = Array.from({ length: 4 }, (_, index) => `line ${index + 1}`).join("\n");

const cleanups = createCleanups();
afterEach(cleanups.runAll);

interface Scene {
  readonly daemon: BootedDaemon;
  program(seat: string): ClaudeBox;
}

/** Boots a daemon over Claude-like seats and spawns each named seat. */
async function bootScene(seats: readonly string[]): Promise<Scene> {
  const home = await makeHome();
  const programs = new Map<string, ClaudeBox>();
  const daemon = await bootDaemon(home, { launcher: claudeSeatLauncher(programs) });
  cleanups.add(async () => {
    await daemon.stop().catch(() => undefined);
    await home.remove();
  });
  for (const seat of seats) {
    unwrap(await daemon.host.spawn({ seat, provider: "claude" }));
  }
  return {
    daemon,
    program: (seat: string): ClaudeBox => {
      const found = programs.get(seat);
      if (found === undefined) {
        throw new Error(`seat ${seat} was never started`);
      }
      return found;
    },
  };
}

/** The inbox path `list` shows for a seat, once the daemon's look has made the socket. */
function inboxOf(daemon: BootedDaemon, seat: string): Promise<string> {
  return awaitValue(
    daemon,
    async (): Promise<string | undefined> => {
      const listed = unwrap(await daemon.host.list());
      return listed.seats.find((row) => row.seat === seat)?.inbox;
    },
    { what: `the inbox of ${seat}` },
  );
}

async function connectTo(scene: Scene, seat: string): Promise<InboxSocket> {
  return await connectInbox(await inboxOf(scene.daemon, seat));
}

function pasted(program: ClaudeBox): string[] {
  return program
    .received()
    .filter((keys) => keys.startsWith(PASTE_START))
    .map((keys) => keys.slice(PASTE_START.length, -PASTE_END.length));
}

test("the inbox folder is owner-only, the socket sealed, and list and seatInfo show the path", async () => {
  const scene = await bootScene(["builder-a"]);

  const path = await inboxOf(scene.daemon, "builder-a");

  const folder = await Bun.file(path.slice(0, path.lastIndexOf("/"))).stat();
  const socket = await Bun.file(path).stat();
  expect(folder.mode % PERMISSION_MODULUS).toBe(OWNER_ONLY_FOLDER);
  expect(socket.mode % PERMISSION_MODULUS).toBe(OWNER_ONLY_SOCKET);
  const seatFacts = unwrap(
    await scene.daemon.host.call("seatInfo", { args: { seat: "builder-a" }, read: readSeatInfoResult }),
  );
  expect(seatFacts.inbox).toBe(path);
});

test("a message of two lines is accepted, entering, entered, typed as one paste and never stamped", async () => {
  const scene = await bootScene(["builder-a"]);
  const socket = await connectTo(scene, "builder-a");

  socket.send({ id: "m1", text: TWO_LINES, from: "phone" });
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "entered" });

  expect(socket.receiptsOf("m1").slice(0, ENTERED_FOLLOW.length)).toEqual(ENTERED_FOLLOW);
  expect(pasted(scene.program("builder-a"))).toEqual([TWO_LINES]);
  expect(scene.program("builder-a").turns()).toEqual([TWO_LINES]);
});

test("the same id on a new connection replays to entered and nothing is typed twice", async () => {
  const scene = await bootScene(["builder-a"]);
  const first = await connectTo(scene, "builder-a");
  first.send({ id: "m1", text: FOUR_LINES });
  await untilReceipt(scene.daemon, first, { id: "m1", receipt: "entered" });

  const second = await connectTo(scene, "builder-a");
  second.send({ id: "m1", text: FOUR_LINES });
  await untilReceipt(scene.daemon, second, { id: "m1", receipt: "entered" });

  expect(second.receiptsOf("m1").slice(0, ENTERED_FOLLOW.length)).toEqual(ENTERED_FOLLOW);
  expect(scene.program("builder-a").turns()).toEqual([FOUR_LINES]);
});

test("a draft holds the message draft-in-box with the draft untouched, and a message goes once the box is clear", async () => {
  const scene = await bootScene(["builder-a"]);
  scene.program("builder-a").setBox("half a thought");
  const socket = await connectTo(scene, "builder-a");

  socket.send({ id: "m1", text: "from the phone" });
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "held" });

  expect(socket.heard().find((answer) => answer.receipt === "held")).toMatchObject({
    reason: "draft-in-box",
  });
  expect(scene.program("builder-a").box()).toBe("half a thought");
  scene.program("builder-a").setBox("");
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "entered" });
  expect(scene.program("builder-a").turns()).toEqual(["from the phone"]);
});

test("a connection closed after accepted loses nothing: status on a new one follows the message to entered", async () => {
  const scene = await bootScene(["builder-a"]);
  scene.program("builder-a").setBox("a draft");
  const first = await connectTo(scene, "builder-a");
  first.send({ id: "m1", text: "keep me" });
  await untilReceipt(scene.daemon, first, { id: "m1", receipt: "held" });
  first.close();

  const second = await connectTo(scene, "builder-a");
  second.send({ status: "m1" });
  await untilReceipt(scene.daemon, second, { id: "m1", receipt: "held" });
  scene.program("builder-a").setBox("");
  await untilReceipt(scene.daemon, second, { id: "m1", receipt: "entered" });

  expect(scene.program("builder-a").turns()).toEqual(["keep me"]);
});

test("cancel of a held message answers done and the message cancelled, and pending lists what waits and ends with done", async () => {
  const scene = await bootScene(["builder-a"]);
  scene.program("builder-a").setBox("a draft");
  const socket = await connectTo(scene, "builder-a");
  socket.send({ id: "m1", text: "first" });
  socket.send({ id: "m2", text: "second" });
  await untilReceipt(scene.daemon, socket, { id: "m2", receipt: "held" });

  const watcher = await connectTo(scene, "builder-a");
  watcher.send({ pending: true });
  await awaitValue(
    scene.daemon,
    () => watcher.heard().find((answer) => answer.pending === true && answer.receipt === "done"),
    { what: "pending's done line" },
  );
  expect(watcher.receiptsOf("m1")).toContain("held");
  expect(watcher.heard().find((answer) => answer.pending === true)).toMatchObject({ count: 2 });

  socket.send({ cancel: "m1" });
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "cancelled" });
  expect(socket.heard().find((answer) => answer.cancel === "m1")).toMatchObject({ receipt: "done" });
  expect(scene.program("builder-a").box()).toBe("a draft");
});

test("a rename adds an alias socket that reaches the same queue", async () => {
  const scene = await bootScene(["builder-a"]);
  const socket = await connectTo(scene, "builder-a");
  socket.send({ id: "m1", text: "before the rename" });
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "entered" });

  unwrap(await scene.daemon.host.seatRename("builder-a", "review-a"));
  const aliasPath = await inboxOf(scene.daemon, "review-a");
  const viaAlias = await connectInbox(aliasPath);
  viaAlias.send({ status: "m1" });
  await untilReceipt(scene.daemon, viaAlias, { id: "m1", receipt: "entered" });

  expect(aliasPath.endsWith("/review-a.sock")).toBe(true);
  expect(viaAlias.receiptsOf("m1").slice(0, ENTERED_FOLLOW.length)).toEqual(ENTERED_FOLLOW);
});

test("a seat that ends loses its socket, and a connection following a message is told refused seat-gone", async () => {
  const scene = await bootScene(["builder-a"]);
  scene.program("builder-a").setBox("a draft");
  const socket = await connectTo(scene, "builder-a");
  socket.send({ id: "m1", text: "waiting" });
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "held" });

  unwrap(await scene.daemon.host.kill("builder-a"));
  await untilReceipt(scene.daemon, socket, { id: "m1", receipt: "refused" });

  expect(socket.heard().find((answer) => answer.receipt === "refused")).toMatchObject({
    reason: "seat-gone",
  });
  await awaitValue(
    scene.daemon,
    () => {
      if (socket.hasEnded()) {
        return true;
      }
    },
    { what: "the connection ended" },
  );
});
