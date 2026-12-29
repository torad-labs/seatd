import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import { pipeSpawnArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import { readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { absolute } from "#kernel/_seat-names.ts";
import { awaitPipeRow, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { type DaemonHome, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { type DesktopSession, desktopSession, linesRead } from "./_pipe-desktop.ts";
import { turnTo } from "./_pipe-turn.ts";
import { becomes } from "./_real-daemon.ts";

/*
 * A renamed pipe seat whose launcher loses its connection: a real `seatd-pipe` runs the Claude Code stand-in
 * (_pipe-claude.ts) as seat `desk`, as Claude Desktop starts one, and a caller calls the seat `desk-reviews`. Its
 * launcher's connection closes as idle, and the launcher, asking `identify`, hears the new name and registers its
 * process again: with the daemon that runs it, with one that is stopping, and with the next one. The seat stays one
 * seat under its new name, and a turn sent by that name through seatd reaches the program.
 */

const LAUNCHED = "desk";
const RENAMED = "desk-reviews";
const SESSION = "5e55a0f0-0000-4000-8000-000000000001";
/** What the launcher says once a seatd answered its registration again, and once one refused it for good. */
const REGISTERED_AGAIN = `seat ${LAUNCHED} registered again`;
const REFUSED_FOR_GOOD = "would not register";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

interface Desk extends DesktopSession {
  /** Everything the launcher wrote to its standard error so far. */
  said(): string;
}

/** Desktop's Code session as seat `desk`, its launcher's standard error read as it comes. */
async function deskOf(home: DaemonHome): Promise<Desk> {
  const workDir = `${home.dir}/work`;
  const transcriptHome = `${home.dir}/harness-home`;
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
  const session = await desktopSession({ daemon: { home }, workDir, transcriptHome }, SESSION);
  let written = "";
  const decoder = new TextDecoder();
  const reading = (async (): Promise<void> => {
    for await (const chunk of session.process.stderr) {
      written += decoder.decode(chunk, { stream: true });
    }
  })();
  cleanups.add(async () => {
    if (session.process.exitCode === null && session.process.signalCode === null) {
      // A launcher a test held still is let go first, so the end it is sent reaches it.
      process.kill(session.process.pid, "SIGCONT");
      session.process.kill();
    }
    await reading;
  });
  return { ...session, said: () => written };
}

function bootOptions(home: DaemonHome): { readonly transcriptHomeDir: ReturnType<typeof absolute> } {
  return { transcriptHomeDir: absolute(`${home.dir}/harness-home`) };
}

/** What a person's turn the stand-in read said. */
function contentOf(line: Readonly<Record<string, unknown>>): unknown {
  const { message } = line;
  if (typeof message === "object" && message !== null && "content" in message) {
    return message.content;
  }
  return undefined;
}

/** The person's turns the stand-in read, in order, once the session closed. */
async function turnsRead(desk: Desk): Promise<readonly unknown[]> {
  const ended = await desk.end();
  return linesRead(ended.stdout)
    .filter((line) => line.type === "user")
    .map((line) => contentOf(line));
}

/** What the launcher said last about registering again: answered, refused for good, or nothing yet. */
function registrationSaid(desk: Desk, after: number): "registered" | "refused" | undefined {
  const said = desk.said().slice(after);
  if (said.includes(REFUSED_FOR_GOOD)) {
    return "refused";
  }
  if (said.includes(REGISTERED_AGAIN)) {
    return "registered";
  }
  return undefined;
}

test(
  "a renamed pipe seat takes turns by its new name after its launcher reconnects and after seatd restarts",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const first = await rig.bootOver(home, holder, bootOptions(home));
    const desk = await deskOf(home);
    const before = await awaitPipeRow(first, LAUNCHED);
    unwrap(await first.host.seatRename(LAUNCHED, RENAMED));

    // Every connection idle past its lease is closed, the launcher's held one among them.
    first.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    const host = await first.connect(first.hostToken);
    cleanups.add(() => host.close());
    const reconnected = { root: first.root, host };
    expect(await awaitValue(reconnected, () => registrationSaid(desk, 0), { what: "the registration" })).toBe(
      "registered",
    );
    expect(await awaitPipeRow(reconnected, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
    expect(unwrap(await host.list()).seats.map((row) => row.seat)).toEqual([RENAMED]);
    await turnTo(reconnected, { seat: RENAMED, words: "after the reconnect" });

    expect(await first.stop()).toBe(0);
    const second = await rig.bootOver(home, holder, bootOptions(home));
    expect(await awaitPipeRow(second, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
    await turnTo(second, { seat: RENAMED, words: "after the restart" });
    expect(await turnsRead(desk)).toEqual(["after the reconnect", "after the restart"]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a renamed pipe seat whose launcher reconnects while seatd stops is held by the next seatd and takes a turn by its new name",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const first = await rig.bootOver(home, holder, bootOptions(home));
    const desk = await deskOf(home);
    const before = await awaitPipeRow(first, LAUNCHED);

    // The launcher is held still while its connection closes as idle, and the seat is renamed while it is away.
    process.kill(desk.process.pid, "SIGSTOP");
    first.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    const host = await first.connect(first.hostToken);
    cleanups.add(() => host.close());
    unwrap(await host.seatRename(LAUNCHED, RENAMED));

    // seatd begins to stop, held in its drain by a launch that waits for its program's report.
    unwrap(
      await host.call("pipeSpawn", {
        args: pipeSpawnArgumentsOf({
          seat: "held-open",
          provider: "/bin/sh",
          workDir: home.dir,
          extraArgs: [],
          adopt: undefined,
          hostSession: undefined,
        }),
        read: readPipeSpawnResult,
      }),
    );
    first.root.signals.raise("SIGTERM");
    expect(await host.spawn({ seat: "late", provider: "claude" })).toMatchObject({
      ok: false,
      error: { kind: "refused", error: "BACKEND_DENIED", reason: "spawn admission is closed" },
    });

    // The launcher wakes inside the drain, connects, hears the new name, and registers its process again.
    const saidBefore = desk.said().length;
    process.kill(desk.process.pid, "SIGCONT");
    // Waited for in real time: the stopping daemon's deadline is on its manual clock, which awaitValue would advance,
    // so the wait itself could end the stop.
    expect(await becomes("the registration during the stop", () => registrationSaid(desk, saidBefore))).toBe(
      "registered",
    );
    const listed = unwrap(await host.list()).seats.find((row) => row.seat === RENAMED);
    expect(listed).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });

    expect(await first.stop()).toBe(0);
    const second = await rig.bootOver(home, holder, bootOptions(home));
    expect(await awaitPipeRow(second, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
    await turnTo(second, { seat: RENAMED, words: "after the stop" });
    expect(await turnsRead(desk)).toEqual(["after the stop"]);
  },
  LONG_TEST_TIMEOUT_MS,
);
