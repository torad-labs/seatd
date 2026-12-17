import { expect, test } from "bun:test";
import { claudeRecordedStartOf, hostFacts, processScopeFixture } from "./_process-scope-fixtures.ts";
import { claudeTurns, seatNamed, withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { holdRollouts } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

const CONFIG_KEY = "CLAUDE_CONFIG_DIR";
const CLAUDE_LAYOUT = {
  format: "processRecords" as const,
  recordsDir: `\${${CONFIG_KEY}:-~/.claude}/sessions`,
  projectsDir: `\${${CONFIG_KEY}:-~/.claude}/projects`,
  pidField: "pid",
  procStartField: "procStart",
  // As the shipped Claude profile: Linux's start ticks, or macOS's UTC ctime of its second.
  procStartForms: ["start", "utc-ctime-seconds"] as const,
};

/** `pid`'s children, as the host's facts list them. */
function childrenOf(pid: number): readonly number[] {
  const read = hostFacts().children(pid);
  if (read.kind !== "known") {
    return [];
  }
  return read.value;
}

type Held = Awaited<ReturnType<typeof holdRollouts>>;

/** The process holder for a seat whose leader runs `children` processes, its harness's config folder under `home`. */
function holdSeat(home: string, children: number): Promise<Held> {
  return holdRollouts([], [], {
    toolChildren: children,
    environment: { [CONFIG_KEY]: `${home}/claude-config` },
    // Each child's config folder is the evidence, so its environment must be one the host shows.
    hasToolsShowingEnvironment: true,
  });
}

/**
 * The seat the holder runs, its leader's children, and the adapter that looks for its transcript. The children are in
 * the seat's scope unless `hasStrayedKids` says they left it.
 */
function wrappedSeat(
  home: string,
  harness: Held,
  hasStrayedKids = false,
): {
  readonly leader: number;
  readonly kids: readonly number[];
  readonly configDir: string;
  readonly adapter: ReturnType<typeof createTranscriptAdapter>;
} {
  const { pid, startedAtMs } = harness.process;
  const kids = childrenOf(pid);
  const members = [harness.process];
  if (!hasStrayedKids) {
    members.push(...kids.map((child) => ({ pid: child, startedAtMs })));
  }
  const scope = processScopeFixture(members);
  const adapter = createTranscriptAdapter({
    homeDir: home,
    processObserver: scope.observer,
    getDeclaration: () => ({ provider: "claude", workDir: home }),
    layoutOf: () => CLAUDE_LAYOUT,
    getProcess: () => ({ ...harness.process, scope: scope.scope }),
  });
  return { leader: pid, kids, configDir: `${home}/claude-config`, adapter };
}

/** Claude Code's record of the session the process with `pid` runs, and that session's transcript. */
function recordSession(home: string, options: { configDir: string; pid: number; sessionId: string }): string {
  const { configDir, pid, sessionId } = options;
  writeFile(
    `${configDir}/sessions/${pid}.json`,
    JSON.stringify({ pid, procStart: claudeRecordedStartOf(pid), sessionId, cwd: home, kind: "interactive" }),
  );
  const transcript = `${configDir}/projects/${slugifyWorkDir(home)}/${sessionId}.jsonl`;
  writeFile(transcript, claudeTurns("host: ship the fix", "shipped"));
  return transcript;
}

test("a seat whose wrapper runs Claude Code as its child finds the transcript the child's record names", async () => {
  await withAsyncHome(async (home) => {
    await using harness = await holdSeat(home, 1);
    const seat = wrappedSeat(home, harness);
    const [child] = seat.kids;
    expect(child).toBeDefined();
    const transcript = recordSession(home, {
      configDir: seat.configDir,
      pid: child ?? 0,
      sessionId: "wrapped-session",
    });
    expect(seat.adapter.locate(seatNamed("claude-eli-2"))?.path).toBe(transcript);
  });
});

test("a recorded child outside the seat's scope is not taken for its harness", async () => {
  await withAsyncHome(async (home) => {
    await using harness = await holdSeat(home, 1);
    const seat = wrappedSeat(home, harness, true);
    expect(seat.kids).toHaveLength(1);
    recordSession(home, { configDir: seat.configDir, pid: seat.kids[0] ?? 0, sessionId: "strayed-session" });
    expect(seat.adapter.locate(seatNamed("strayed-seat"))).toBeUndefined();
  });
});

test("the leader's own record wins over a child's", async () => {
  await withAsyncHome(async (home) => {
    await using harness = await holdSeat(home, 1);
    const seat = wrappedSeat(home, harness);
    const own = recordSession(home, {
      configDir: seat.configDir,
      pid: seat.leader,
      sessionId: "leader-session",
    });
    recordSession(home, { configDir: seat.configDir, pid: seat.kids[0] ?? 0, sessionId: "child-session" });
    expect(seat.adapter.locate(seatNamed("direct-seat"))?.path).toBe(own);
  });
});

test("two children that both keep a record name no transcript, rather than a guess between them", async () => {
  await withAsyncHome(async (home) => {
    await using harness = await holdSeat(home, 2);
    const seat = wrappedSeat(home, harness);
    expect(seat.kids).toHaveLength(2);
    const [first = 0, second = 0] = seat.kids;
    const only = recordSession(home, { configDir: seat.configDir, pid: first, sessionId: "child-0" });
    // Establish that the first record is usable before adding a second and requiring ambiguity.
    expect(seat.adapter.locate(seatNamed("two-harnesses"))?.path).toBe(only);
    recordSession(home, { configDir: seat.configDir, pid: second, sessionId: "child-1" });
    expect(seat.adapter.locate(seatNamed("two-harnesses"))).toBeUndefined();
  });
});

/** How long before a child began an earlier process with its pid stamped its own start. */
const EARLIER_LIFE_MS = 600_000;

/**
 * The socketless record Claude Code 2.1.330 keeps of a session Claude Desktop runs: no start of its own, only the
 * wall-clock ms it stamped as it began, `stampedAt`.
 */
function recordDesktopSession(
  home: string,
  options: { configDir: string; pid: number; sessionId: string; stampedAt: number; entrypoint?: string },
): string {
  const { configDir, pid, sessionId, stampedAt } = options;
  writeFile(
    `${configDir}/sessions/${pid}.json`,
    JSON.stringify({
      pid,
      sessionId,
      cwd: home,
      startedAt: stampedAt,
      kind: "interactive",
      entrypoint: options.entrypoint ?? "claude-desktop",
    }),
  );
  const transcript = `${configDir}/projects/${slugifyWorkDir(home)}/${sessionId}.jsonl`;
  writeFile(transcript, claudeTurns("host: ship the fix", "shipped"));
  return transcript;
}

/** A wrapper whose two tool children run under their own config folder, as Splice runs each head. */
async function holdSplitConfig(home: string, configDir: string): ReturnType<typeof holdRollouts> {
  return await holdRollouts([], [], {
    toolChildren: 2,
    environment: { [CONFIG_KEY]: `${home}/launch-config` },
    toolEnvironment: { [CONFIG_KEY]: configDir },
    hasToolsShowingEnvironment: true,
  });
}

test("a Desktop child under its own config folder is found by the start it stamped, and an earlier life's record is not", async () => {
  await withAsyncHome(async (home) => {
    const configDir = `${home}/claude-config`;
    // Splice gives each head its own config folder: the wrapper is launched with another, which holds no record.
    await using harness = await holdSplitConfig(home, configDir);
    const seat = wrappedSeat(home, harness);
    expect(seat.kids).toHaveLength(2);
    const [current = 0, recycled = 0] = seat.kids;
    const own = recordDesktopSession(home, {
      configDir,
      pid: current,
      sessionId: "desktop",
      stampedAt: Date.now(),
    });
    // Were the earlier life's record taken as the second child's, two children would name no folder between them.
    recordDesktopSession(home, {
      configDir,
      pid: recycled,
      sessionId: "earlier-life",
      stampedAt: Date.now() - EARLIER_LIFE_MS,
    });
    expect(seat.adapter.locate(seatNamed("desktop-seat"))?.path).toBe(own);
  });
});

test("an SDK-driven child under its own config folder is found by the start it stamped", async () => {
  await withAsyncHome(async (home) => {
    const configDir = `${home}/claude-config`;
    await using harness = await holdSplitConfig(home, configDir);
    const seat = wrappedSeat(home, harness);
    const [driven = 0] = seat.kids;
    // Splice's Desktop bridge runs Claude Code over stream-json with no Desktop entrypoint: the SDK's.
    const own = recordDesktopSession(home, {
      configDir,
      pid: driven,
      sessionId: "sdk",
      stampedAt: Date.now(),
      entrypoint: "sdk-cli",
    });
    expect(seat.adapter.locate(seatNamed("sdk-seat"))?.path).toBe(own);
  });
});

test("a terminal session's record that writes no start never names its child's config folder", async () => {
  await withAsyncHome(async (home) => {
    const configDir = `${home}/claude-config`;
    await using harness = await holdSplitConfig(home, configDir);
    const seat = wrappedSeat(home, harness);
    const [terminal = 0] = seat.kids;
    recordDesktopSession(home, {
      configDir,
      pid: terminal,
      sessionId: "terminal",
      stampedAt: Date.now(),
      entrypoint: "cli",
    });
    expect(seat.adapter.locate(seatNamed("terminal-seat"))).toBeUndefined();
  });
});
