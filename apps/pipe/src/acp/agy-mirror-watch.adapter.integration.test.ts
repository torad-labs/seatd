import { afterAll, expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { openSummariesScene, type SummariesScene } from "../adapters/agy-state/_agy-summaries-scene.ts";
import { type End, endOwned, ownChild, ownFolder } from "./_acp-owned-processes.ts";
import type { AcpSessionMapping, AcpSessionMapStore, JsonValue } from "./acp.types.ts";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";
import { claudeTranscriptPathOf, createSessionMapStore } from "./acp-files.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * `seatd-pipe --sync-agy --watch` as its user service runs it, over a home of the test's own: a conversation `agy`
 * goes on writing, one it starts while the mirror runs, and one it renames all reach the shared Claude transcripts
 * within the mirror's old five-second clock. The bound holds on that clock and on file events alike, so the test says
 * what reaches the mirror and how soon, not how. A conversation a closed Desktop session holds, whose own transcript
 * is in another project's folder than `agy`'s workspace, is passed over at every pass: no second transcript is begun
 * under the session's id, and the session's hand-over cursor stays where its bridge left it.
 */

/** The old five-second clock, and two seconds for a loaded machine to run the pass. */
const REACHED_WITHIN_MS = 7000;
const LOOK_MS = 50;
const TEST_MS = 60_000;
const FIRST = "c0ffee00-0000-4000-8000-000000000001";
const SECOND = "c0ffee00-0000-4000-8000-000000000002";
/** The conversation a closed Desktop session holds. */
const HELD = "c0ffee00-0000-4000-8000-000000000003";
const DESKTOP_SESSION = "de5c0000-0000-4000-8000-000000000001";
/** The session's map as its bridge left it: the cursor names a row of the session's own transcript. */
const BRIDGE_MAP: AcpSessionMapping = { agySessionId: HELD, lastSyncedUuid: "desktop-row-1" };

afterAll(endOwned);

function stepLine(entries: readonly (readonly [string, JsonValue | undefined])[]): string {
  return `${JSON.stringify(wireObject(entries))}\n`;
}

function userLine(text: string): string {
  return stepLine([
    ["source", "USER_EXPLICIT"],
    ["type", "USER_INPUT"],
    ["created_at", "2026-12-20T20:00:00Z"],
    ["content", `<USER_REQUEST>\n${text}\n</USER_REQUEST>`],
  ]);
}

function modelLine(text: string): string {
  return stepLine([
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["created_at", "2026-12-20T20:00:02Z"],
    ["model", "gemini-4-neon-high"],
    ["content", text],
  ]);
}

interface Scene {
  readonly home: string;
  readonly workspace: string;
  readonly summaries: SummariesScene;
  readonly removeHome: End;
}

async function writeTranscript(scene: Scene, id: string, text: string): Promise<void> {
  const logs = `${fixtureBrainOf(scene.home)}/${id}/.system_generated/logs`;
  await Bun.$`mkdir -p ${logs}`.quiet();
  const file = Bun.file(`${logs}/transcript.jsonl`);
  let before = "";
  if (await file.exists()) {
    before = await file.text();
  }
  await Bun.write(file, `${before}${text}`);
}

function addSummary(scene: Scene, id: string, title: string): void {
  scene.summaries.add(id, { title, workspace: scene.workspace });
}

async function openScene(): Promise<Scene> {
  const home = `/tmp/seatd-mirror-watch-${crypto.randomUUID()}`;
  const removeHome = ownFolder(home);
  const workspace = `${home}/workspace`;
  await Bun.$`mkdir -p ${workspace} ${fixtureBrainOf(home)}`.quiet();
  return { home, workspace, summaries: openSummariesScene(home), removeHome };
}

function sessionMapsOf(scene: Scene): AcpSessionMapStore {
  return createSessionMapStore(`${scene.home}/.claude/sessions`);
}

/**
 * A closed Desktop session that holds `HELD`, in which `agy` took a turn since: the session's map, and its own
 * transcript in the folder of another project than `agy`'s workspace.
 */
async function addDesktopSession(scene: Scene): Promise<void> {
  await sessionMapsOf(scene).write(DESKTOP_SESSION, BRIDGE_MAP);
  const own = claudeTranscriptPathOf(`${scene.home}/.claude`, {
    projectSlug: claudeProjectFolderOf(`${scene.home}/elsewhere`),
    sessionId: DESKTOP_SESSION,
  });
  const row = { type: "user", uuid: "desktop-row-1", message: { role: "user", content: "held question" } };
  await Bun.write(own ?? "", `${JSON.stringify(row)}\n`);
  await writeTranscript(scene, HELD, `${userLine("held question")}${userLine("a turn from the CLI")}`);
  addSummary(scene, HELD, "Held");
}

async function mirrored(scene: Scene, id: string): Promise<string> {
  const path = claudeTranscriptPathOf(`${scene.home}/.claude`, {
    projectSlug: claudeProjectFolderOf(scene.workspace),
    sessionId: id,
  });
  const file = Bun.file(path ?? "");
  if (!(await file.exists())) {
    return "";
  }
  return await file.text();
}

/** Looks at the mirror's copy of `id` until it holds `text`; how long it took, or undefined past the bound. */
async function reached(scene: Scene, id: string, text: string): Promise<number | undefined> {
  const started = performance.now();
  while (performance.now() - started < REACHED_WITHIN_MS) {
    if ((await mirrored(scene, id)).includes(text)) {
      return performance.now() - started;
    }
    await Bun.sleep(LOOK_MS);
  }
  return undefined;
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk);
    if (text.includes("\n")) {
      break;
    }
  }
  return text.split("\n")[0] ?? "";
}

test(
  "a conversation agy goes on writing, one it starts and one it renames reach the mirror within five seconds",
  async () => {
    const scene = await openScene();
    await writeTranscript(scene, FIRST, userLine("first question"));
    addSummary(scene, FIRST, "First");
    await addDesktopSession(scene);
    const mirror = Bun.spawn({
      cmd: [process.execPath, `${import.meta.dir}/../main.ts`, "--sync-agy", "--watch"],
      env: Object.fromEntries([
        ["PATH", Bun.env.PATH ?? ""],
        ["HOME", scene.home],
        ["CLAUDE_CONFIG_DIR", `${scene.home}/.claude`],
      ]),
      stdout: "pipe",
      stderr: "ignore",
    });
    const endMirror = ownChild(mirror);
    try {
      const first: unknown = JSON.parse(await firstLine(mirror.stdout));
      expect(first).toMatchObject({ scanned: 2, mirrored: 1, skippedElsewhere: 1 });
      expect(await mirrored(scene, FIRST)).toContain("first question");

      await writeTranscript(scene, FIRST, modelLine("first answer"));
      expect(await reached(scene, FIRST, "first answer")).toBeDefined();

      // Written first, so the pass that takes the next conversation's change has looked at this one's again too.
      await writeTranscript(scene, HELD, userLine("another turn from the CLI"));
      await writeTranscript(scene, SECOND, userLine("second question"));
      addSummary(scene, SECOND, "Second");
      expect(await reached(scene, SECOND, "second question")).toBeDefined();

      scene.summaries.rename(SECOND, "Second, renamed");
      expect(await reached(scene, SECOND, "Second, renamed")).toBeDefined();

      // The first pass and the one its later turn named found the Desktop session's conversation, and left it.
      expect(await mirrored(scene, DESKTOP_SESSION)).toBe("");
      expect(await mirrored(scene, HELD)).toBe("");
      expect(await sessionMapsOf(scene).read(DESKTOP_SESSION)).toEqual(BRIDGE_MAP);
    } finally {
      endMirror();
      scene.summaries.close();
      scene.removeHome();
    }
  },
  TEST_MS,
);
