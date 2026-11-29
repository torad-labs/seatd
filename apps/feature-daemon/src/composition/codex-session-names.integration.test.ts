import { describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "../../e2e/_awaits.ts";
import { drive, unwrap } from "../../e2e/_harness.ts";
import { bootCodexDaemon, type CodexDaemon } from "./_codex-daemon.ts";
import { latestReply, RUNNING_SESSION, SEAT, writeRollout } from "./_codex-probes.ts";

/*
 * A Codex seat's name and its session's (33-session-names.md sections 2 to 4), as the daemon root wires them: Codex's
 * launch takes no name, so seatd names the session in Codex's session index once it has found the session, and a
 * person's later rename in that index renames the seat by the standard. Codex's own first title never counts. Only
 * the PTY, systemd and the clock are fakes; the rollout and the index are files the test writes where Codex does.
 */

/** Other sessions' lines after the seat's, more than the 4 MiB a first read of the index takes. */
const OTHER_NAME_BYTES = 1000;
const OTHER_LINES = 5000;
/** How often the names that follow the seats are read, and how many reads the test waits through. */
const NAME_TICK_MS = 2000;
const NAME_TICKS = 10;

/** One line of Codex's session index: the session it names, and the name. */
interface IndexLine {
  readonly id: string;
  readonly name: string;
}

function indexLineOf(raw: string): IndexLine {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || !("id" in parsed) || !("thread_name" in parsed)) {
    throw new Error(`not a session index line: ${raw}`);
  }
  return { id: String(parsed.id), name: String(parsed.thread_name) };
}

function indexPathOf(daemon: CodexDaemon): string {
  return `${daemon.folders.harnessHome}/.codex/session_index.jsonl`;
}

async function indexLines(daemon: CodexDaemon): Promise<readonly IndexLine[]> {
  const text = await Bun.file(indexPathOf(daemon)).text();
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map(indexLineOf);
}

async function appendIndex(daemon: CodexDaemon, line: IndexLine): Promise<void> {
  const before = await Bun.file(indexPathOf(daemon)).text();
  const at = new Date(daemon.root.clock.now()).toISOString();
  const added = `{"id":"${line.id}","thread_name":"${line.name}","updated_at":"${at}"}`;
  await Bun.write(indexPathOf(daemon), `${before}${added}\n`);
}

async function listedName(daemon: CodexDaemon): Promise<string | undefined> {
  return unwrap(await daemon.host.list()).seats[0]?.seat;
}

/** A running Codex seat whose rollout the lookup found, its index holding Codex's own first title. */
async function foundCodexSeat(): Promise<CodexDaemon> {
  const daemon = await bootCodexDaemon();
  const { declared } = daemon.folders;
  unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
  unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
  await writeRollout(daemon, { sessionId: RUNNING_SESSION, cwd: declared });
  await Bun.write(indexPathOf(daemon), "");
  await appendIndex(daemon, { id: RUNNING_SESSION, name: "Fix the composer" });
  await latestReply(daemon);
  return daemon;
}

describe("a Codex seat and its session's name", () => {
  test("the session is named after the seat once, in the index, after Codex's own title", async () => {
    await using daemon = await foundCodexSeat();
    const named = await awaitValue(
      daemon,
      async () => (await indexLines(daemon)).find((line) => line.name === SEAT),
      { what: "the seat's name in the session index" },
    );
    expect(named.id).toBe(RUNNING_SESSION);
    expect(await listedName(daemon)).toBe(SEAT);
    const seatLines = (await indexLines(daemon)).filter((line) => line.name === SEAT);
    expect(seatLines).toHaveLength(1);
  });

  test("a person's later rename in the index renames the seat by the standard, and is not written back", async () => {
    await using daemon = await foundCodexSeat();
    await awaitValue(daemon, async () => (await indexLines(daemon)).find((line) => line.name === SEAT), {
      what: "the seat's name in the session index",
    });
    await appendIndex(daemon, { id: RUNNING_SESSION, name: "Composer perf" });
    // The seat works in `declared`, outside any repository, so the folder names its project.
    const expected = "declared-composer-perf";
    const renamed = await awaitValue(
      daemon,
      async () => {
        const name = await listedName(daemon);
        if (name === expected) {
          return name;
        }
      },
      { what: `the seat renamed ${expected}` },
    );
    expect(renamed).toBe(expected);
    const rows = unwrap(await daemon.host.list()).seats;
    expect(rows.map((row) => row.seat)).toEqual([expected]);
    expect((await indexLines(daemon)).at(-1)?.name).toBe("Composer perf");
    // The name its process was launched under still reaches it.
    expect(unwrap(await daemon.host.status(SEAT)).seat).toBe(SEAT);
    expect(unwrap(await daemon.host.status(expected)).seat).toBe(expected);
  });
});

describe("a Codex seat whose session's names lie before what seatd could read of the index", () => {
  test("is not named over the person's name it cannot see", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await writeRollout(daemon, { sessionId: RUNNING_SESSION, cwd: declared });
    // Codex's own title, then the person's name, and then more of other sessions than a first read takes.
    await Bun.write(indexPathOf(daemon), "");
    await appendIndex(daemon, { id: RUNNING_SESSION, name: "Fix the composer" });
    await appendIndex(daemon, { id: RUNNING_SESSION, name: "Composer perf" });
    const others = `{"id":"another-session","thread_name":"${"x".repeat(OTHER_NAME_BYTES)}"}\n`.repeat(
      OTHER_LINES,
    );
    await Bun.write(indexPathOf(daemon), `${await Bun.file(indexPathOf(daemon)).text()}${others}`);
    await latestReply(daemon);
    for (let tick = 0; tick < NAME_TICKS; tick += 1) {
      daemon.root.clock.advance(NAME_TICK_MS);
      await Bun.sleep(1);
    }
    expect((await indexLines(daemon)).some((line) => line.name === SEAT)).toBe(false);
    expect(await listedName(daemon)).toBe(SEAT);
  });
});
