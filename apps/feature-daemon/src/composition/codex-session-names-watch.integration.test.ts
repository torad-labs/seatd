import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { drive, unwrap } from "../../e2e/_harness.ts";
import { bootCodexDaemon, type CodexDaemon } from "./_codex-daemon.ts";
import { advance, EARLIER_SESSION, LATER_SESSION, replyIn } from "./_codex-probes.ts";

/*
 * What the names that follow Codex seats still see while an idle seat's session is not looked up again
 * (33-session-names.md sections 3 and 4, 15-fleet-commands.md section 8). A rollout begun in the window of two seats in
 * one checkout, refused to one while the other could have begun it, is found once the other's session is, though
 * nothing about that seat itself changed: at the next read when the other's session is recorded in its declaration,
 * and within a minute when the other has none. A rollout filed with nothing drawn, or found only after the profiles
 * are reloaded, is found too. Only the PTY, systemd and the clock are fakes; the rollouts, the index and the profiles
 * are files the test writes where Codex and the operator do.
 */

const TEST_TIMEOUT_MS = 120_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

/** How often the names are read; past the settling time, and the reads a change is followed within. */
const NAME_TICK_MS = 2000;
const SETTLED_MS = 5000;
const FOLLOWED_TICKS = 3;
const TURNS = 8;
/** When the first seat's session began after its start, and when the second seat starts: past the skew of that. */
const FIRST_SESSION_AFTER_MS = 1000;
const SECOND_STARTS_AFTER_MS = 7000;
/** The length of `YYYY-MM-DDTHH:MM:SS`, which is what a rollout's file name carries of its start. */
const ROLLOUT_STAMP_LENGTH = 19;
/** How long after a seat started a rollout it filed with nothing drawn is found: a minute after its last draw, and a read or two. */
const LATE_FOUND_MS = 64_000;
/** Past the first minute after a seat last drew, so the next lookup of it is one the minute made. */
const PAST_A_MINUTE_MS = 70_000;
/** Where a moved Codex keeps its rollouts, which only a reloaded profile names. */
const MOVED_SESSIONS = ".codex-moved/sessions";
const FIRST = "beside-first";
const NAMED = "beside-named";

/** A program that draws a line for the wake and for each write, and nothing between. */
function drawsWhenWritten(): SimScript {
  const output = new TextEncoder().encode("ok\r\n");
  return { turns: Array.from({ length: TURNS }, () => ({ output, exitCode: undefined })) };
}

function indexPathOf(daemon: CodexDaemon): string {
  return `${daemon.folders.harnessHome}/.codex/session_index.jsonl`;
}

/** A line of Codex's session index, as Codex writes its own first title for a session. */
async function appendIndex(
  daemon: CodexDaemon,
  line: { readonly id: string; readonly name: string },
): Promise<void> {
  const file = Bun.file(indexPathOf(daemon));
  const before = await file.text();
  const at = new Date(daemon.root.clock.now()).toISOString();
  await Bun.write(file, `${before}{"id":"${line.id}","thread_name":"${line.name}","updated_at":"${at}"}\n`);
}

async function indexNamesOf(daemon: CodexDaemon, id: string): Promise<readonly string[]> {
  return (await Bun.file(indexPathOf(daemon)).text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.id === id)
    .map((entry) => String(entry.thread_name));
}

/**
 * A rollout Codex filed for `sessionId` in the checkout, its session begun at `beganAt`, which may be before the file
 * is written, and Codex's own first title for it in the index.
 */
async function begin(
  daemon: CodexDaemon,
  rollout: { readonly sessionId: string; readonly beganAt: number; readonly sessionsDir?: string },
): Promise<void> {
  const { sessionId, sessionsDir = ".codex/sessions" } = rollout;
  const iso = new Date(rollout.beganAt).toISOString();
  const day = iso.slice(0, 10).replaceAll("-", "/");
  const stamp = iso.slice(0, ROLLOUT_STAMP_LENGTH).replaceAll(":", "-");
  const path = `${daemon.folders.harnessHome}/${sessionsDir}/${day}/rollout-${stamp}-${sessionId}.jsonl`;
  const meta = {
    timestamp: iso,
    type: "session_meta",
    payload: { id: sessionId, timestamp: iso, cwd: daemon.folders.declared, originator: "codex-tui" },
  };
  const reply = {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: replyIn(sessionId) }],
    },
  };
  await Bun.write(path, `${JSON.stringify(meta)}\n${JSON.stringify(reply)}\n`);
  await appendIndex(daemon, { id: sessionId, name: `Codex ${sessionId.slice(-1)}` });
}

test("a Codex seat beside another in its checkout is named once the other's session is found, though it drew nothing since", async () => {
  await using daemon = await bootCodexDaemon({ scriptFor: drawsWhenWritten });
  const { declared } = daemon.folders;
  await Bun.write(indexPathOf(daemon), "");
  unwrap(await daemon.host.declare({ seat: FIRST, provider: "codex", workDir: declared }));
  unwrap(await daemon.host.declare({ seat: NAMED, provider: "codex", workDir: declared }));
  unwrap(await drive(daemon.root, daemon.host.start({ seat: FIRST })));
  const firstBegan = daemon.root.clock.now() + FIRST_SESSION_AFTER_MS;
  await advance(daemon, SECOND_STARTS_AFTER_MS);
  unwrap(await drive(daemon.root, daemon.host.start({ seat: NAMED })));
  await advance(daemon, SETTLED_MS);
  // The second seat's rollout is written, and the seat draws, so its session is looked up, and refused: the first
  // seat, whose session is not yet known, could have begun it.
  await begin(daemon, { sessionId: LATER_SESSION, beganAt: daemon.root.clock.now() });
  unwrap(await daemon.host.write({ seat: NAMED, bytes: "go\r" }));
  await advance(daemon, SETTLED_MS);
  expect(await indexNamesOf(daemon, LATER_SESSION)).toEqual(["Codex 6"]);

  // A person works in the first seat, and Codex files its rollout at that first turn, the session begun before the
  // second seat started. The watch finds the first seat's session, so the second seat's rollout is its own, though
  // nothing about the second seat changed.
  unwrap(await daemon.host.write({ seat: FIRST, bytes: "go\r" }));
  await begin(daemon, { sessionId: EARLIER_SESSION, beganAt: firstBegan });
  await advance(daemon, FOLLOWED_TICKS * NAME_TICK_MS);
  expect(await indexNamesOf(daemon, EARLIER_SESSION)).toContain(FIRST);
  expect(await indexNamesOf(daemon, LATER_SESSION)).toContain(NAMED);
});

test("a Codex rollout filed seconds after the seat last drew, with nothing drawn since, is named after the seat within a minute", async () => {
  await using daemon = await bootCodexDaemon({ scriptFor: drawsWhenWritten });
  await Bun.write(indexPathOf(daemon), "");
  unwrap(await daemon.host.declare({ seat: NAMED, provider: "codex", workDir: daemon.folders.declared }));
  unwrap(await drive(daemon.root, daemon.host.start({ seat: NAMED })));
  const startedAt = daemon.root.clock.now();
  await advance(daemon, SETTLED_MS);
  await begin(daemon, { sessionId: LATER_SESSION, beganAt: daemon.root.clock.now() });
  await advance(daemon, LATE_FOUND_MS - (daemon.root.clock.now() - startedAt));
  expect(await indexNamesOf(daemon, LATER_SESSION)).toContain(NAMED);
});

test("a Codex seat beside another with no declaration is named within a minute of the other's session being found", async () => {
  await using daemon = await bootCodexDaemon({ scriptFor: drawsWhenWritten });
  const { declared } = daemon.folders;
  await Bun.write(indexPathOf(daemon), "");
  // Raw launches: neither seat has a declaration to record a session in.
  unwrap(await daemon.host.spawn({ seat: FIRST, provider: "codex", workDir: declared }));
  const firstBegan = daemon.root.clock.now() + FIRST_SESSION_AFTER_MS;
  await advance(daemon, SECOND_STARTS_AFTER_MS);
  unwrap(await daemon.host.spawn({ seat: NAMED, provider: "codex", workDir: declared }));
  await advance(daemon, SETTLED_MS);
  await begin(daemon, { sessionId: LATER_SESSION, beganAt: daemon.root.clock.now() });
  unwrap(await daemon.host.write({ seat: NAMED, bytes: "go\r" }));
  // Refused while the first seat could have begun it, past the second seat's first minute.
  await advance(daemon, PAST_A_MINUTE_MS);
  expect(await indexNamesOf(daemon, LATER_SESSION)).toEqual(["Codex 6"]);

  unwrap(await daemon.host.write({ seat: FIRST, bytes: "go\r" }));
  await begin(daemon, { sessionId: EARLIER_SESSION, beganAt: firstBegan });
  await advance(daemon, FOLLOWED_TICKS * NAME_TICK_MS);
  expect(await indexNamesOf(daemon, EARLIER_SESSION)).toContain(FIRST);
  await advance(daemon, LATE_FOUND_MS);
  expect(await indexNamesOf(daemon, LATER_SESSION)).toContain(NAMED);
});

test("a Codex rollout only a reloaded profile says where to find is named after the seat at the next read", async () => {
  await using daemon = await bootCodexDaemon({ scriptFor: drawsWhenWritten });
  const { declared, harnessHome } = daemon.folders;
  await Bun.write(indexPathOf(daemon), "");
  unwrap(await daemon.host.declare({ seat: NAMED, provider: "codex", workDir: declared }));
  unwrap(await drive(daemon.root, daemon.host.start({ seat: NAMED })));
  await begin(daemon, {
    sessionId: LATER_SESSION,
    beganAt: daemon.root.clock.now(),
    sessionsDir: MOVED_SESSIONS,
  });
  unwrap(await daemon.host.write({ seat: NAMED, bytes: "go\r" }));
  await advance(daemon, SETTLED_MS);
  expect(await indexNamesOf(daemon, LATER_SESSION)).toEqual(["Codex 6"]);

  const profiles = [
    { provider: "codex", transcripts: { format: "dayFolders", roots: [`${harnessHome}/${MOVED_SESSIONS}`] } },
  ];
  await Bun.write(daemon.root.config.harnessProfilesPath, JSON.stringify(profiles));
  await daemon.root.signals.reload();
  await advance(daemon, FOLLOWED_TICKS * NAME_TICK_MS);
  expect(await indexNamesOf(daemon, LATER_SESSION)).toContain(NAMED);
});
