import { expect, test } from "bun:test";
import { claudeRecordedStartOf, hostFacts, processScopeFixture } from "./_process-scope-fixtures.ts";
import { claudeTurns, seatNamed, withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { holdRollouts } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

/**
 * More processes beside a seat's harness than the walk of its whole scope reads. A seat whose tools run a browser
 * holds more: one such seat held 33 processes and 397 threads at 03:10 CT on November 18, 2026, and its transcript
 * could not be found, so seatd could confirm none of the messages given to it while it worked.
 */
const BUSY_TOOLS = 70;
const CONFIG_KEY = "CLAUDE_CONFIG_DIR";

/** Where the claude profile keeps its records and transcripts, as the daemon's default profile names them. */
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

test("a claude seat's transcript is found while its tools run more processes than a walk of its scope reads", async () => {
  await withAsyncHome(async (home) => {
    const configDir = `${home}/claude-config`;
    await using harness = await holdRollouts([], [], {
      toolChildren: BUSY_TOOLS,
      environment: { [CONFIG_KEY]: configDir },
    });
    const { pid, startedAtMs } = harness.process;
    const tools = childrenOf(pid).map((child) => ({ pid: child, startedAtMs }));
    expect(tools).toHaveLength(BUSY_TOOLS);
    const scope = processScopeFixture([harness.process, ...tools]);
    const sessionId = "busy-seat-session";
    writeFile(
      `${configDir}/sessions/${pid}.json`,
      JSON.stringify({
        pid,
        procStart: claudeRecordedStartOf(pid),
        sessionId,
        cwd: home,
        kind: "interactive",
      }),
    );
    const transcript = `${configDir}/projects/${slugifyWorkDir(home)}/${sessionId}.jsonl`;
    writeFile(transcript, claudeTurns("host: ship the fix", "shipped"));
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: scope.observer,
      getDeclaration: () => ({ provider: "claude", workDir: home }),
      layoutOf: () => CLAUDE_LAYOUT,
      getProcess: () => ({ ...harness.process, scope: scope.scope }),
    });
    expect(adapter.locate(seatNamed("busy-seat"))?.path).toBe(transcript);
  });
});
