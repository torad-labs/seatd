import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { unwrap } from "./_harness.ts";
import { advance, WATCH_MS } from "./_name-watch.ts";
import {
  inspectWriter,
  SESSION_SEAT as SEAT,
  type SessionIdentityRig,
  sessionIdentityRig,
  startWriter,
} from "./_session-identity-rig.ts";

/*
 * The name watch over a seat an operator binds to one of the sessions its program holds open: the binding is what
 * says which session is the seat's, so the watch follows the bound session from the bind on, across a daemon
 * restart, and stops following it when the binding is cleared or the bound file is no longer the one bound. The seat
 * runs a real program under a real holder, which holds two Codex rollouts open; Codex's session index is a file the
 * test writes where Codex does.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

/** How many reads of the names the test lets pass where nothing should change. */
const QUIET_PERIODS = 5;
const CHOSEN = "chosen-session";

function indexPathOf(rig: SessionIdentityRig): string {
  return `${rig.home.rootDir}/.codex/session_index.jsonl`;
}

/** Adds a line to Codex's session index, as Codex or a person renaming the session writes one. */
async function appendIndex(
  rig: SessionIdentityRig,
  line: { readonly id: string; readonly name: string },
): Promise<void> {
  const file = Bun.file(indexPathOf(rig));
  const before = await file.text();
  const at = new Date(rig.daemon.root.clock.now()).toISOString();
  await Bun.write(file, `${before}{"id":"${line.id}","thread_name":"${line.name}","updated_at":"${at}"}\n`);
}

async function indexNamesOf(rig: SessionIdentityRig, id: string): Promise<readonly string[]> {
  return (await Bun.file(indexPathOf(rig)).text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.id === id)
    .map((entry) => String(entry.thread_name));
}

async function listedSeat(rig: SessionIdentityRig): Promise<string | undefined> {
  return unwrap(await rig.daemon.host.list()).seats[0]?.seat;
}

/** Starts the writer, which holds both sessions' rollouts open, and lets the watch read it while neither is its. */
async function startWatchedWriter(rig: SessionIdentityRig): Promise<void> {
  await Bun.write(indexPathOf(rig), "");
  // Codex's own first title for each session, which never counts as a person's.
  await appendIndex(rig, { id: "first-session", name: "Codex first" });
  await appendIndex(rig, { id: CHOSEN, name: "Codex chosen" });
  await startWriter(rig);
  await advance(rig.daemon, QUIET_PERIODS * WATCH_MS);
}

/** Binds the seat to the chosen session, and waits for the watch to name that session after the seat. */
async function bindChosen(rig: SessionIdentityRig): Promise<void> {
  const inspected = await inspectWriter(rig);
  unwrap(
    await rig.daemon.host.sessionBind({
      seat: SEAT,
      sessionId: CHOSEN,
      selection: inspected.selection ?? "",
    }),
  );
  await awaitValue(
    rig.daemon,
    async () => {
      if ((await indexNamesOf(rig, CHOSEN)).includes(SEAT)) {
        return true;
      }
    },
    { what: "the bound session named after the seat" },
  );
}

/** The seat's name once it ends with `suffix`, as a rename after its session's name makes it. */
function renamedTo(rig: SessionIdentityRig, suffix: string): Promise<string> {
  return awaitValue(
    rig.daemon,
    async () => {
      const seat = await listedSeat(rig);
      if (seat?.endsWith(suffix) === true) {
        return seat;
      }
    },
    { what: `the seat renamed to end with ${suffix}` },
  );
}

/** Gives the chosen session a name a person chose, and answers what the seat is called a few reads later. */
async function seatAfterRename(rig: SessionIdentityRig, name: string): Promise<string | undefined> {
  await appendIndex(rig, { id: CHOSEN, name });
  await advance(rig.daemon, QUIET_PERIODS * WATCH_MS);
  return listedSeat(rig);
}

test("a session an operator binds an idle seat to is named after the seat, and a person's name for it renames the seat", async () => {
  await using rig = await sessionIdentityRig();
  await startWatchedWriter(rig);
  // While the program holds both sessions open, neither is the seat's.
  expect(await indexNamesOf(rig, CHOSEN)).toEqual(["Codex chosen"]);
  expect(await indexNamesOf(rig, "first-session")).toEqual(["Codex first"]);

  await bindChosen(rig);
  await appendIndex(rig, { id: CHOSEN, name: "Bound rename" });
  expect((await renamedTo(rig, "bound-rename")).endsWith("bound-rename")).toBe(true);
});

test("a bound seat is still followed after the daemon restarts with nothing kept", async () => {
  await using rig = await sessionIdentityRig();
  await startWatchedWriter(rig);
  await bindChosen(rig);
  await rig.restart();
  await appendIndex(rig, { id: CHOSEN, name: "After restart" });
  expect((await renamedTo(rig, "after-restart")).endsWith("after-restart")).toBe(true);
});

test("once the binding is cleared, a name given the session no longer renames the seat", async () => {
  await using rig = await sessionIdentityRig();
  await startWatchedWriter(rig);
  await bindChosen(rig);
  const bound = unwrap(await rig.daemon.host.sessionInspect(SEAT));
  unwrap(await rig.daemon.host.sessionClear({ seat: SEAT, selection: bound.selection ?? "" }));
  await advance(rig.daemon, WATCH_MS);
  expect(await seatAfterRename(rig, "Cleared rename")).toBe(SEAT);
});

test("neither immediate nor delayed replacement of a bound file transfers rename authority", async () => {
  for (const [delay, title] of [
    [0, "Foreign rename"],
    [2 * WATCH_MS, "Recreated rename"],
  ] as const) {
    await using rig = await sessionIdentityRig();
    await startWatchedWriter(rig);
    await bindChosen(rig);
    await Bun.file(rig.secondPath).delete();
    await advance(rig.daemon, delay);
    await Bun.write(rig.secondPath, `${JSON.stringify({ type: "session_meta", payload: { id: CHOSEN } })}\n`);
    await advance(rig.daemon, WATCH_MS);
    expect(await seatAfterRename(rig, title), title).toBe(SEAT);
  }
});
