import { afterAll, expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { AFTER, at, COMPACTED, EARLY, MIDWAY, recordsOf, said } from "./_acp-transcript-lines.ts";
import type { JsonRecord, TranscriptStore } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSessionMapStore } from "./acp-files.adapter.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createTranscriptStore } from "./acp-transcript-store.adapter.ts";

/*
 * A warm `--agy` resume of a transcript an earlier bridge left without `agy`'s last compaction, on real files: the
 * transcript is mended before the session map is read, so `agy` is never handed its own compaction as another
 * model's turns, while a turn another model wrote after it still is.
 */

const SESSION = "claude-sess-7";
const AGY = "agy-warm-99";
const AGY_SUMMARY = "agy's own summary of what it did before compacting";
const AGY_HELD = 510_000;
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

function warmAgy(prompts: JsonRecord[]): FakeAgy {
  return createFakeAgy((method, params) => {
    if (method === "reopen") {
      return {
        kind: "result",
        result: { ...ROSTER_RESULT, sessionId: stringField(params, "sessionId") ?? "" },
      };
    }
    if (method === "prompt") {
      prompts.push(params);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** Resumes `SESSION` on `agy` over `lines`, with the map saying `agy` was last handed `lastSyncedUuid`. */
async function resumeOver(
  lines: readonly string[],
  lastSyncedUuid: string,
): Promise<{
  readonly prompt: string;
  readonly transcript: string;
}> {
  const root = `/tmp/seatd-open-transcript-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const transcriptPath = `${root}/projects/-work/${SESSION}.jsonl`;
  const sessionsDir = `${root}/sessions`;
  const checkpoint = wireObject([
    ["step_index", 1],
    ["type", "CHECKPOINT"],
    ["content", AGY_SUMMARY],
    ["created_at", at(COMPACTED)],
    ["input_tokens", AGY_HELD],
  ]);
  await Bun.write(
    `${fixtureBrainOf(root)}/${AGY}/.system_generated/logs/transcript.jsonl`,
    `${JSON.stringify(checkpoint)}\n`,
  );
  await Bun.write(transcriptPath, `${lines.join("\n")}\n`);
  await Bun.write(
    `${sessionsDir}/acp-map-${SESSION}.json`,
    JSON.stringify({ agySessionId: AGY, lastSyncedUuid, hasPinnedServers: false }),
  );
  const prompts: JsonRecord[] = [];
  const harness = createSessionHarness({ argv: [`--resume=${SESSION}`], agy: warmAgy(prompts) });
  const roots = {
    agyState: createTranslatorAgyState(root),
    backupRoot: `${root}/state/transcript-backups`,
  };
  const deps = {
    ...harness.deps,
    openTranscript: (): TranscriptStore =>
      createTranscriptStore(() => transcriptPath, { roots, sessionsDir, log: (): undefined => undefined }),
    sessionMap: createSessionMapStore(sessionsDir),
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-new", message: { role: "user", content: "Back on Gemini" } });
  stdin.end();
  await running;
  return { prompt: JSON.stringify(prompts), transcript: await Bun.file(transcriptPath).text() };
}

test("a warm resume after agy's compaction is mended in at the tail hands agy nothing of its own", async () => {
  const resumed = await resumeOver([said("a", null, EARLY), said("b", "a", MIDWAY)], "b");

  const [first, second, boundary, summary] = recordsOf(resumed.transcript.trimEnd().split("\n"));
  expect([first?.uuid, second?.uuid]).toEqual(["a", "b"]);
  expect(boundary).toMatchObject({ subtype: "compact_boundary", logicalParentUuid: "b" });
  expect(summary).toMatchObject({ isCompactSummary: true, parentUuid: boundary?.uuid });
  expect(JSON.stringify(summary)).toContain(AGY_SUMMARY);
  expect(resumed.prompt).toContain("Back on Gemini");
  expect(resumed.prompt).not.toContain(AGY_SUMMARY);
  expect(resumed.prompt).not.toContain("another model");
});

test("a turn another model wrote after agy compacted is still handed over, without agy's own summary", async () => {
  const lines = [said("a", null, EARLY), said("b", "a", MIDWAY), said("c", "b", AFTER)];

  const resumed = await resumeOver(lines, "b");

  expect(resumed.prompt).toContain("said c");
  expect(resumed.prompt).toContain("another model");
  expect(resumed.prompt).not.toContain(AGY_SUMMARY);
  expect(resumed.prompt).not.toContain("said b");
});
